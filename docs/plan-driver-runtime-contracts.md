# plan-driver-runtime-contracts

> 状态：施工中

## 目标与非目标

### 目标
面向 `agy-overseer-next`（v5.5.0）的驱动–运行时契约体系开展**零 DDL、渐进式架构修缮与增强**，收口外部实测问题与全仓同类模式，彻底解耦「请求意图 / 宿主实测配置 / 协议活性与进展 / 终态收敛 / 交付成立 / 事务容错」六层边界：
1. **Wave 1 · 结算容错、跨成员故障阻断、停机清理与 `workers.json` 非法槽止损**：预先自 `packages/store/src/writes-advance.ts`（当前 797 行）迁出交付生效与故障检查叶模块，落地正式结算与早退结算三级容错守卫、跨成员本段故障推进阻断、提交后同步登记 `pendingHandoverByCase`、`CaseEngine#disposeAll()` + 三驱动 `dispose()` 停机清理，以及 `workers.json`（v1/v2）禁用保活与非法内置槽局部隔离（`INVALID_INPUT/worker_config_invalid`）。
2. **Wave 2 · 观测真相、三态 Gateway、入口 `mode` 消歧与 Wait 投影闭环**：解码 Codex 对象态 `sandbox`（兼容字符串 + 脱敏 `sandboxDetail`，零本机绝对根路径泄漏），透传 ACP 宿主 `allowedValues`（完整列表做内存策略匹配、仅展示/存储截断至 `32×64` 字符）与平铺配置更新，单源存放 `configDiagnostics`（防双写），将 Hermes Gateway 拆为三态证据，按是否存在 `members` 消歧 `overseer_submit_wait` / `case(start)` 顶层 `mode`，并在 `status` / `case_status`（直接读在途 Run 而非 `selectedReports`）/ `wait` 投影有界观测事实（注册进 `wait-budget` Step 1/2 裁剪守住 512 KiB）。
3. **Wave 3 · 协议活性保活、三驱动对称熔断与 Codex 在线收敛**：打通 `ports.ts#onActivity` → `RunActivityTracker`（两处指纹短路均接入 15s 同类有效活动保活）→ `recordRunActivityTx` → 正式结算末窗合并的数据通路；分离协议活性、有效进展与熔断复位，补齐 ACP 非工具流式帧活性上报；三驱动统一连续 5 / 累计 15 双阈值且仅明确成功工具执行清零连续计数（Codex 拒收先按结构化方法名分类写类/非写类再传递）；为 Codex 共享单一在途只读探活（3–5m 观察性早探活不刷新 `activityVersion` 且不耗 `maxSilenceExtensions`、延长耗尽前受硬截止约束的最终必读、`DriverRunHandlePort.requestReadback?()` 唤醒），临时轮（选项 A，维持默认 `ephemeral: true`）仅允许同连接 `includeTurns: false` 活性探测（绝不发 `includeTurns: true` 且 `idle + turns:[]` 不伪造完成）。
4. **Wave 4 · 零提权策略门禁、复用漂移、写交付诚实性与 UI 收口**：开放 `workers.json` v2 受控槽位 `mode`（保留 `agy-acp` 默认 `mode="auto"`，贯通快照显式覆盖与同号重放兼容）；将 `mode_unsupported` 与 `sandbox_readonly` 纳入 `PRE_START_BLOCKED_REASONS` 并于 `beforePromptWrite` 终核；`codex-gpt` `access === 'read'` 启用原生单向只读收窄（仅确证参数不支持且未受理时降级告警，发送结果不明保持 `unknown` 留锁），`access === 'write'` 仅确证 `sandbox.type === 'readOnly'` 启前阻断（**严禁拦截本机 `workspaceWrite + on-request + user`**）；显式模型/写模式失配禁静默降档；`session-reuse` 增加历史 `observed` 漂移检查；落地全路径 `waiting / needs_ruling / write_delivery_unverified` 反假阳性完成（保 `failed/empty_output` 优先级）+ 返工前版缺失 `unavailable` 贯通 + 显式 `next: 'retry'`（配套 `resume:retry` 建议动作，仅对该退出原因有效、覆盖 `single` `extraRuns` 与 `review_loop` 首轮无 `V` 恢复）；UI 只读消费新诊断字段并同步活体 Spec 与 `docs/inbox.md`。

### 非目标
- **严禁隐式提权与越界写配置**：绝不向 Codex 写任务自动注入 `approvalPolicy: "never"` 或更宽 `sandbox`，绝不硬编码 ACP 写模式自动跳转，绝不修改用户 `~/.codex` 或 `~/.gemini/config/config.json`。
- **严禁破坏既定内核红线**：`reconcile` 绝对纯只读不写库不自动 `release`；`unknown` 占位严禁自动释放；不引入第 8 个包、不引入通用策略 DSL、不做 SQLite DDL 变更（维持 `user_version = 5`、4 张 `STRICT` 表与 10 索引）；严禁按静默时长自动强杀或自动重派/换驱动；不扩张 `legacy-compat.ts`。
- **不吞并独立专项**：不覆盖 `docs/inbox.md` 中的「Windows 平台可执行发现与路径/命令安全专项」「worktrees `GIT_*` 清洗与大文件预算」「受限 L1 原语化与同席增量复核（`CompiledTurnSpec`）」及无关的看板性能优化/SQLite 索引调整。

---

## Phase 0 实机实证契约基线（已隔离验证）

| 验证对象 | 实测事实（`os.tmpdir()` 隔离探针） | 锁定设计约束 |
| :--- | :--- | :--- |
| **`agy acp 1.6.1`** | `default`：本机直接编辑文件（`fileModified: true`，非物理只读沙箱），`run_command` 弹权限请求，回 `reject_once` 后空输出 `end_turn`（`agent_message_chunk: 0`）；<br>`accept-edits`：同上，仍拦死 `run_command` 并空输出；<br>`auto`：唯一同时无交互跑通编辑与安全命令的模式；<br>`plan`：劫持为 `/plan` 规划流并写 `implementation_plan.md` 等批准；<br>`session/resume`：返回完整 `configOptions`，但重置 `mode="default"`、`model="gemini-4-neon"`。 | ① 保留现役 `agy-acp` 默认 `mode="auto"`，通过 `workers.json` v2 开放用户显式槽位 `mode`；<br>② 绝不将 `access === 'read'` 切为 `plan` 或误认为 `default` 已只读，保持只读提示并标注 `readonly_policy_unverified`；<br>③ 写任务请求 `mode` 明确不在宿主 `allowedValues` 时启前 `preStartBlocked` 附 `allowedValues`；<br>④ 续聊继续重下发 `model`/`thought_level`/`mode`。 |
| **`codex app-server 0.171.0-alpha.13.2`** | ① `thread/start(ephemeral: true)` 返回对象态 `sandbox: { type: "workspaceWrite", ... }`，本机 `workspaceWrite + on-request + user` 12/12 写成功；<br>② `thread/start(sandbox: "read-only")` 返回 `{ type: "readOnly", networkAccess: false }`，OS 沙箱直拒写盘（`fileModified: false`）；<br>③ `turn/start(sandboxPolicy: { type: "readOnly" })` 单轮生效、不改基线、`fileModified: false`；<br>④ `ephemeral: true` 同连接 `thread/read(includeTurns: true)` 硬拒 `-32600: ephemeral threads do not support includeTurns`；`includeTurns: false` 可在同连接返回 `thread.status.type`（在途 `"active"` → 完卷 `"idle"`，`turns: []`）。 | ① 仅在 `access === 'write'` 且确证 `sandbox.type === 'readOnly'` 时启前阻断，**严禁按 `on-request + user` 误杀**；<br>② `access === 'read'` 启用原生单向只读收窄（新线程 `sandbox: "read-only"`，续聊单轮 `turn/start` `sandboxPolicy: { type: "readOnly" }`，仅确证参数不支持且未受理时降级告警）；<br>③ 维持临时轮默认策略（选项 A），仅对临时轮开放同连接 `includeTurns: false` 活性探测，绝不向临时轮发 `includeTurns: true`。 |
| **`hermes-agent 1.1.1`** | `session/new` 与 `session/resume` 均返回完整 `configOptions`（`edit_approval_policy`: `ask / workspace_session / session`），常规本地会话 `_meta` 与握手不含 Gateway 字段。 | 保持 `read` `edit_approval_policy="ask"` 强守卫，将 Gateway 证据拆分为 `capabilityDeclared | confirmedActive | activityUnknown`，仅 `confirmedActive` 触发阻断/留锁。 |

---

## 输入 / 预期转移 / 禁止行为 契约表

| 域 / 触发输入 | 预期状态转移与产出 | 禁止行为（不变量） |
| :--- | :--- | :--- |
| **结算事务锁忙 / 不可写与跨成员故障阻断** | ① `db-types.ts` 显式区分 `BEGIN` 失败 / 确认回滚成功 / 提交或回滚不明；仅对已确认未提交的瞬时 `SQLITE_BUSY` 同步 Store 写事务追加至多 1 次短退避重试（每次重读状态、重算决策、独立移交候选，绝不重复归档或冻结）；<br>② 仍失败则调 `writes-settlement-fallback.ts`：仅针对当前实例在途 Run 落 `unknown/settlement_failed`、`released_at = NULL` 留全锁、不退预算与 hold；已终态/异实例停写；单发或无活跃兄弟且属当前 running segment 时切 `waiting/fault`，尚有活跃兄弟延迟切案；轮内子 Run 仅结子 Run 并通知父方；提交后发 `.done`；<br>③ **跨成员推进阻断**：`writes-advance.ts` 在 `planAdvance` 及副作用前检查本段是否已出现故障结算（含 `settlement_failed` / `unknown`），保留兄弟自身结算事实，阻断广播、内嵌续派与错误退还 hold，最后一个非轮内兄弟收口切案（限当前 running segment）；<br>④ 准备失败分支的 `#settleEarlyExit` 异常须独立隔离，不得被外层 `catch` 再次结算为 `adapter_start_error`；`pendingHandoverByCase` 在 Store 提交返回后的同一同步调用栈内登记，早于 `enqueueRunOp` 让出执行权；持续不可写经 `SidecarDiagnosticsRing` + 有界未结故障暴露 `/v1/health`。 | 严禁重跑归档/Git 冻结/驱动；严禁重试业务 `BUSY`/`STALE_CONTROL` 或提交结果不明；严禁回滚后留脏 `pendingHandoverByCase`；严禁覆盖已暂停/关闭/换段的 Case；严禁破坏既有 `SAVEPOINT ovsr_advance_sp` 局部回滚。 |
| **`workers.json` 非法内置槽（v1 + v2）** | 显式 `enabled: false` 且含非法字段 → 保留禁用并记告警，派发优先报 `INVALID_INPUT/worker_disabled`；<br>未显式禁用但含非法字段 → 局部隔离该槽并记 `invalidReason`，派发报 `INVALID_INPUT/worker_config_invalid`，不进入 `alternatives`/`candidates`，其余合法槽正常可用。 | 严禁非法内置槽回落为默认 `enabled: true` 或默认驱动/模型；严禁拖垮其他有效槽位；严禁写回磁盘 `workers.json`。 |
| **三驱动活性与交互拒收** | 正文/思考块/可信增长用量刷新 `lastFrameAt` + `lastProgressAt`（`RunActivityTracker` 两处指纹短路均支持同类有效活动最长 15s 保活落库刷新 `updated_at`，无事件绝不造假心跳）；<br>三驱动统一连续 5 次（第 6 次熔断）+ 累计 15 次（第 16 次熔断，永不清零）；**仅可识别且明确成功的工具/命令执行清零 `consecutiveDenied`**；Codex 在 `dispatchCodexServerRequest` 丢失方法身份前先完成写类/非写类分类。 | 严禁让纯文本解释/思考块/无状态 `item/completed` 清零 `consecutiveDenied`；严禁把普通命令审批或用户输入拒绝误计为写类拒收；严禁在 `RunLiveness` 中保存正文/思考内容或原始载荷。 |
| **Codex 在线探活与 `requestReadback()`** | ① 持久轮：维持终态静默窗，早探活（3–5m 无有效进展）、按需 `requestReadback()` 与延长耗尽前受硬截止约束的最终必读共用单一在途只读 `thread/read(includeTurns: true)`；命中终态立即收敛，命中 `active` 仅更新 `liveness.remoteState = 'active'`（**不递增 `activityVersion`、不清空 `silenceExtensionsUsed`**）；硬截止预算耗尽直接诚实落 `unknown`；<br>② `overseer_stop` 对 `external` 句柄经 `DriverRunHandlePort.requestReadback?()` 唤醒单次按需核实（保留既有 `external` 停止回执语义与 `StopEvidence`）；<br>③ 临时轮：仅允许同连接 `thread/read(includeTurns: false)` 观测 `active`/`idle`（`idle + turns:[]` 不伪造完成，断线仍禁新连接重读）。 | 严禁突破 `hardDeadlineAt`；严禁修改 `reconcile` 纯只读语义或自动 `release`；严禁伪造 `external` 取消成功；严禁对临时轮发 `includeTurns: true`。 |
| **写任务策略失配与只读收窄** | ① 将 `mode_unsupported` 与 `sandbox_readonly` 加入 `PRE_START_BLOCKED_REASONS`；`agy-acp` `access === 'write'` 请求 `mode` 不在完整宿主 `allowedValues`（内存中用未截断列表判断，仅展示/存储截断 `32×64`）→ `blocked/mode_unsupported` + `preStartBlocked: true`；显式 `model` 不在 `allowedValues` 或实测不符（含 `beforePromptWrite` 终核）→ `blocked/model_unavailable` + `preStartBlocked: true`；<br>② `codex-gpt` `access === 'read'` 新线程传 `sandbox: "read-only"`、续聊单轮 `turn/start` 传 `sandboxPolicy: { type: "readOnly" }`：**仅当 RPC 确证参数不支持且请求未受理（无 `turn/started`）时才降级告警**，发送结果不明（超时/断线/缺 ID）严守 `unknown` 留锁；`access === 'write'` 确证 `sandbox.type === 'readOnly'` → `blocked/sandbox_readonly` + `preStartBlocked: true`；续聊 `thread/settings/update` 对显式模型失配明确阻断；<br>③ `hermes-acp` 写任务显式模式失配 → `blocked/mode_unsupported` + `preStartBlocked: true`。 | 严禁拦截 `workspaceWrite + on-request + user`；严禁在 `sentTurnStart=true` 且结果不明时去掉 `sandboxPolicy` 重发；严禁自动改写宿主不支持的 `mode` 或自动提权；严禁对 AGY 只读切 `plan`/`default`；严禁 `session/resume` 退回 `session/new`；严禁在 `sandboxDetail` 持久化本机绝对根路径数组。 |
| **写交付证据不足（`write_delivery_unverified`）与 `next: 'retry'`** | ① 统一纯裁决同时约束交付生效（`effective: false`、不写 `deliveryPostId` 退出锚点）、`single` 自动闭案（`decideSingleSettlement`）、`review_loop` 首轮 `implement` 零变更与 `commitEffectiveDeliveryV` 回退路径及后继预留；保 `failed/empty_output` 优先级（空正文无变更绝不升格 `completed`）；返工区分“首次交付”与“必须比较但前版缺失”，后者落 `ReviewBasis: unavailable`；<br>② 新增仅对 `write_delivery_unverified` 有效的显式 `next: 'retry'`（复用内部 `kind: 'retry'`，绑定原写成员、原阶段与原 cycle，保留 `1 + reviewers` 完整配对预算、hold 与占位检查，支持 `single` 凭 `extraRuns` 恢复）；同波贯通 `tool-schemas.ts`、`validation.ts`、`resume-plan.ts`、`writes-resume.ts`、`exit-boundary.ts`（`resume:retry` 建议动作，独立于既有裸 `retry` 兼容别名）、`errors.ts`、`ui.ts`、`wait-validate.ts`、`host-context.ts`。 | 严禁覆盖合法 `ask_human`/`ask_peer`/`handover`/动作解析错/停稳降级；严禁令普通 `continue` 获取写权；严禁在未同步贯通 `next: 'retry'` 前上线该停靠态。 |

---

## 零 DDL 存储与 800 行容量拆解规划

- **零 DDL 边界**：保持 `user_version = 5`、4 张 `STRICT` 表与 10 索引零变更。遵循 `packages/store/src/db-types.ts#mergePatchObject`（仅 `observed` 递归合并，其余顶层键整键覆盖）：
  - `runs.binding_json`：规范化 `observed.sandbox`（兼容字符串）+ 脱敏 `sandboxDetail`（零本机路径数组）、唯一权威的 `configDiagnostics`（含验证态与展示用有界 `allowedValues <= 32 × 64` 字符，不与 `result_json` 双写）、Hermes 三态 `gatewayState`；
  - `runs.result_json`：完整有界子对象 `liveness`、`interaction`、`deliveryAssessment`（`takeAndDispose()` 回收的末窗活性并入正式结算）；历史缺项诚实显示“未采集”。
- **容量拆解（基于实测：`acp-lifecycle-helpers.ts` 798、`writes-advance.ts` 797、`codex-gpt-session.ts` 788、`case-engine.ts` 782、`workers.ts` 773、`acp-lifecycle.ts` 769、`codex-gpt-connection.ts` 755；硬上限 `<= 800` 行，按职责按需拆离零环叶模块，不机械凑数）**：
  - Wave 1 预先自 `packages/store/src/writes-advance.ts` 迁出交付生效/故障检查辅助（如 `packages/store/src/writes-advance-helpers.ts`（拟新增）），并新增 `packages/store/src/writes-settlement-fallback.ts`（拟新增）与 `packages/sidecar/src/settlement-guard.ts`（拟新增）；
  - Wave 2–4 按需抽离 `packages/protocol/src/driver-policy.ts`（拟新增）、`packages/protocol/src/interaction-breaker.ts`（拟新增）、`packages/protocol/src/write-delivery.ts`（拟新增）、`packages/drivers/src/acp-policy.ts`（拟新增）、`packages/drivers/src/acp-activity.ts`（拟新增）、`packages/drivers/src/codex-gpt-liveness.ts`（拟新增）；
  - **测试文件容量**：`tests/unit/drivers/wave2-3-acp-hardening.test.ts`（794 行）与 `tests/integration/w4a-codex-gpt.test.ts`（786 行）已近上限，新增回归统一落入独立场景测试文件（严禁撑爆 800 行）。

---

## 分波清单

### Wave 1 · 结算容错、跨成员故障阻断、停机清理与 `workers.json` 非法槽止损
- [x] 在 `packages/store/src/db-types.ts` 显式区分 `BEGIN` 失败、确认回滚成功与提交/回滚状态不明的事务错误元数据；自 `packages/store/src/writes-advance.ts`（797 行）迁出本段故障检查与交付辅助至 `packages/store/src/writes-advance-helpers.ts`（拟新增），在 `planAdvance` 与副作用前识别本段故障结算（阻断广播、内嵌续派与误退 hold，限当前 running segment，最后一个非轮内兄弟切案）。
- [x] 新增 `packages/store/src/writes-settlement-fallback.ts`（拟新增）实现独立最小故障结算事务（同实例在途守卫、`unknown/settlement_failed`、留全锁 `released_at = NULL`、不退预算与 hold、单发/无活跃兄弟切 `waiting/fault`、轮内子 Run 仅结子 Run 并通知父方、提交后发 `.done`）。
- [x] 新增 `packages/sidecar/src/settlement-guard.ts`（拟新增）封装正式结算与早退结算三级容错守卫（可证明未提交的瞬时 `SQLITE_BUSY` 最多 1 次短退避重试且重读状态重算决策 → 最小故障结算 → 复用 `SidecarDiagnosticsRing` + 有界未结故障暴露 `/v1/health`），接入 `packages/sidecar/src/case-engine.ts`（隔离准备失败分支 `#settleEarlyExit` 异常防外层二次结算）；将 `packages/sidecar/src/case-engine-multi.ts` 中 `pendingHandoverByCase` 改为 Store 提交返回后的同一同步调用栈内登记（每次尝试独立候选，回滚即丢弃）。
- [x] 为三驱动补齐既有 `DriverAdapter.dispose?()` 实现（外部驱动仅清理本地资源），升级 `CaseEngine#disposeAll()` 覆盖正在启动的迟到句柄与全部在途句柄。
- [x] 升级 `packages/protocol/src/workers-config.ts`（同时覆盖 v1 内存归一化与 v2 解析）与 `packages/sidecar/src/workers.ts`：内置槽显式 `enabled: false` 含非法键保留禁用报 `worker_disabled`，未禁用含非法键局部隔离报 `INVALID_INPUT/worker_config_invalid` 且不入 `alternatives`/`candidates`；同步更新 `tests/unit/protocol/w4a-codex-workers-policy.test.ts` 旧断言并新增 Wave 1 独立回归套件。
- [x] 完成 Wave 1 离线全检 + OVSR 配套盲审 + 独立提交。

### Wave 2 · 观测真相、三态 Gateway、入口 `mode` 消歧与 Wait 投影闭环
- [x] 新增 `packages/protocol/src/driver-policy.ts`（拟新增）收敛跨驱动观测事实、三态 Gateway、`RunLiveness`、`InteractionSummary` 与 `DeliveryAssessment` 契约；升级 `packages/drivers/src/codex-gpt-protocol.ts` 解码对象态 `sandbox` 为兼容字符串 `observed.sandbox` + 脱敏 `sandboxDetail`（零本机路径泄漏）。
- [x] 抽离 `packages/drivers/src/acp-policy.ts`（拟新增），升级 `packages/drivers/src/acp-session.ts` 与 `packages/drivers/src/hermes-acp-helpers.ts`：在唯一权威位置 `binding_json.configDiagnostics` 保留展示用有界 `allowedValues <= 32×64` 与当前 `observed`、支持 ACP 平铺配置更新；将 Hermes Gateway 拆分为 `capabilityDeclared | confirmedActive | activityUnknown` 三态，仅 `confirmedActive` 触发留锁/阻断，同步更新 `tests/integration/w4a-hermes-acp.test.ts:561-573` 断言。
- [x] 按“是否存在 `members`”消歧 `packages/mcp/src/submit-wait.ts`、`packages/mcp/src/validation.ts`、`packages/protocol/src/tools.ts` 与 `packages/protocol/src/tool-schemas.ts` 顶层 `mode`：放行 `dispatch` 与无 `members` 单发 `case(start)` 顶层驱动 `mode`（拒 `'any'|'all'`、不混淆 `workspace.mode`），有 `members`（含 `template: 'single'` 带 `members`）仅认成员级 `mode` 并补类型校验，同步更新 `tests/unit/protocol/protocol.test.ts:155-164` 断言。
- [x] 在 `packages/store/src/queries-row-mappers.ts`、`packages/store/src/queries-views.ts`、`packages/mcp/src/wait-projection.ts` 与 `packages/mcp/src/wait-budget.ts` 增量投影运行期观测/告警/在途活性摘要（`case_status` 直接读取当前段活跃 Run 而非 `selectedReports`，不膨胀 `list(compact)` 与 `case_list`），并将全部新增字段注册进 `STEP1_AND_STEP2_STRIPPED_ITEM_KEYS` 守住 512 KiB 门禁。
- [x] 完成 Wave 2 离线全检 + OVSR 配套盲审 + 独立提交。

### Wave 3 · 协议活性保活、三驱动对称熔断与 Codex 在线收敛
- [x] 新增 `packages/protocol/src/interaction-breaker.ts`（拟新增）实现三驱动共享双阈值计数规则（连续 5 / 累计 15 永不清零，仅可识别且明确成功工具执行清零连续计数，保留单测注入）；打通 `packages/protocol/src/ports.ts#onActivity` → `packages/sidecar/src/case-engine.ts` → `packages/sidecar/src/activity-throttle.ts`（两处指纹短路均支持同类有效活动最长 15s 保活落库，无事件绝不造假心跳）→ `packages/store/src/writes-start-run.ts#recordRunActivityTx` → 正式结算合并末窗活性的数据通路。
- [x] 抽离 `packages/drivers/src/acp-activity.ts`（拟新增），升级 `packages/drivers/src/acp-lifecycle.ts`、`packages/drivers/src/acp-permission.ts`、`packages/drivers/src/codex-gpt-connection.ts` 与 `packages/drivers/src/codex-gpt-protocol.ts`：补齐 ACP `agent_message_chunk`/`agent_thought_chunk`/`usage_update` 轻量活性与进展上报；Codex 拒收在丢失方法名前按结构化方法名精确区分写类拒收与非写类拒收（普通命令/用户输入拒绝不误计为写类拒收），清除 `*/delta` 与无状态 `item/completed` 的泛化复位，在诊断文本保留安全工具名/方法名。
- [x] 抽离 `packages/drivers/src/codex-gpt-liveness.ts`（拟新增），升级 `packages/drivers/src/codex-gpt-session.ts`、`packages/protocol/src/ports.ts`、`packages/sidecar/src/case-engine-stop.ts` 与 `packages/sidecar/src/run-runtime-state.ts`：持久轮早探活（3–5m）、按需 `requestReadback()` 与延长耗尽前受硬截止约束的最终必读共用单一在途只读请求（观察到 `active` 不刷新 `activityVersion`、不清空 `silenceExtensionsUsed`）；临时轮仅开放同连接 `includeTurns: false` 活性探测（绝不发 `includeTurns: true` 且 `idle + turns:[]` 不伪造完成）。
- [x] 同步更新 `tests/unit/drivers/wave2-3-acp-hardening.test.ts` 与 `tests/integration/wave2-3-drivers-hardening.test.ts:252-365,690-727` 旧断言，并将新增回归落位至独立测试文件。
- [x] 完成 Wave 3 离线全检 + OVSR 配套盲审 + 独立提交。

### Wave 4 · 策略门禁、复用漂移、写交付诚实性、UI 展示与文档收口
- [ ] 扩展 `packages/protocol/src/workers-config-schema.ts`、`packages/protocol/src/workers-config.ts` 与 `packages/sidecar/src/workers.ts`：开放 `workers.json` v2 槽位级可选 `mode`（保留 `agy-acp` 默认 `mode="auto"`，补齐 `buildWorkerExecutionSnapshot` 显式覆盖，验收同号省略 `mode` 跨热改重放与改显式 `mode` 冲突，不扩张 `legacy-compat.ts`）；将 `mode_unsupported` 与 `sandbox_readonly` 加入 `PRE_START_BLOCKED_REASONS` 并在 `beforePromptWrite` 终核：
  - `agy-acp`：`access === 'write'` 请求 `mode` 不在完整宿主 `allowedValues` → `blocked/mode_unsupported` + `preStartBlocked: true`；显式 `model` 不在 `allowedValues` 或实测不符 → `blocked/model_unavailable` + `preStartBlocked: true`（同步更新 `tests/unit/drivers/acp-core-and-images.test.ts:622-636`）；`access === 'read'` 不误切 `plan`/`default`，诚实标 `readonly_policy_unverified`；
  - `codex-gpt`：`access === 'read'` 新线程传 `sandbox: "read-only"`、续聊单轮 `turn/start` 传 `sandboxPolicy: { type: "readOnly" }`（仅确证参数不支持且未受理时降级告警，发送结果不明保持 `unknown`）；`access === 'write'` 仅确证 `sandbox.type === 'readOnly'` 启前 `preStartBlocked`（**严禁拦截 `workspaceWrite + on-request + user`**）；续聊 `thread/settings/update` 显式模型失配阻断；
  - `hermes-acp`：写任务显式模式失配启前 `preStartBlocked`，保持只读 `edit_approval_policy="ask"` 强守卫。
- [ ] 升级 `packages/sidecar/src/session-reuse.ts` 与 `packages/sidecar/src/session-reuse-helpers.ts`：在 6 字段指纹外叠加历史 `observed` 策略/模式/模型漂移检查，并核验续聊后配置一致性（禁退 `session/new`）。
- [ ] 新增 `packages/protocol/src/write-delivery.ts`（拟新增），贯通 `writes-settle.ts`、`writes-advance.ts`、`case-advance.ts`、`case-advance-single.ts` 落地 `waiting / needs_ruling / write_delivery_unverified`（`effective: false`、不写 `deliveryPostId` 退出锚点、保 `failed/empty_output` 优先级）；贯通 `case-engine-resume.ts` / `dispatch-context.ts` / `worktree-review-basis.ts` 区分首次交付与返工前版缺失（落 `unavailable`）；同波落地显式 `next: 'retry'` 与 `resume:retry` 建议动作（贯通 `tool-schemas.ts`、`validation.ts`、`resume-plan.ts`、`resume-plan-helpers.ts`、`writes-resume.ts`、`exit-boundary.ts`、`errors.ts`、`ui.ts`、`wait-validate.ts`、`host-context.ts`，严禁普通 `continue` 获取写权）。
- [ ] 升级 `packages/protocol/src/reasons.ts`、`packages/protocol/src/ui.ts` 与 `packages/ui/src/`（`run-observability.ts`、`RunOverviewTab.tsx`、`RunDetailView.tsx` 等），只读展示新原因标签、活性进展、策略偏差与拒收诊断（不改核心信息架构，保 29 项公开导出与 11 文件静态包白名单，补生成 `ui:preview` 核验）。
- [ ] 完成 Wave 4 离线全检 + OVSR 配套盲审 + 独立提交；随后更新 `docs/specs/drivers.md`、`docs/specs/kernel-store.md`、`docs/specs/case-protocol.md` 与 `docs/inbox.md`（仅删除本次实际清偿子项），运行隔离 `--profile=next` 实机回归，清空 `notes` `## 待跟进` 后按收口纪律独立提交 `git rm` 过程文档。

---

## 验收标准

### 自动验证（每波必过）
1. `pnpm --config.verify-deps-before-run=false run typecheck`
2. `pnpm --config.verify-deps-before-run=false run version:check`
3. `pnpm --config.verify-deps-before-run=false run test:spec`
4. `pnpm --config.verify-deps-before-run=false run test:all`
5. `pnpm --config.verify-deps-before-run=false run build`
6. `pnpm --config.verify-deps-before-run=false run check:capacity`（全部生产与测试文件 `<= 800` 行）

### 隔离实机 / 人工确认项（全波收口前）
1. 隔离 `--profile=next` 实机回归验证：本机 `codex-gpt` `workspaceWrite + on-request + user` 写任务零误杀且 `binding.observed.sandbox` 可见；`codex-gpt` 只读原生收窄不改全局配置；`agy-acp` `mode="auto"` 零退化且写任务不支持 `mode` 启前 `preStartBlocked` 附 `allowedValues`；`RunActivityTracker` 流式输出期 `updatedAt` 定期刷新不冻结。
2. 离线生成 `pnpm --config.verify-deps-before-run=false run ui:preview` 核验无布局回归；合并与推送由用户最终确认。
