# plan-collaboration-portability

> 状态：施工中

## 目标与非目标

### 目标
1. **修复 P0-1（`agy-acp` 轮内 `ovsr-peer/ask_peer` 权限拒收、测试假阳性与空回伪完成）**：先修正测试夹具 `fake-acp-worker.ts` 拒绝仍调用的假阳性及 `session/resume` MCP 透传；经 `--profile=next` 隔离实机抓包对齐真实 `agy acp` 线缆 `session/update(tool_call)` 与 `session/request_permission` 结构，严守**绝不凭标题（含带服务名前缀标题）认证工具身份**的窄放行红线打通轮内 `ask_peer`；同步在 ACP 终态仲裁拦截读轮空正文（并结合冻结证据处理写轮与 `missing_baseline_commit` `unknown` 优先留锁）。
2. **修复 P0-2（`salon(blind_parallel)` 首次公开轮 `delta` 漏注协作者白名单）**：将 `deliveredPeerGuide` 贯通 `source-context.ts#resolveUnifiedContext`、ACP/Codex 补丁与 Store（严格仅成功 `markStartedTx` 首次记账，防 `applySettledRunRowInTx` 失败回写）；经 `collectResumeDeltaChain` 判定首次解除盲审进入非盲 depth-0 回合时精准补注一次 `ask_peer` / `canHandover` 白名单指引（缺键历史回退仅认已交付非盲 depth-0 **full** 回合，显式 `false` 不回退，排除 `handover`/`ask_reply`/轮内子 Run），补齐真实记账断言。
3. **演进 P1（按成员能力感知的 `imagePaths` 投递）**：以编译后 `plan.participants`（仅排除真正 standby `advisor`）与**实探有效能力交集**判定图片准入；单发或全部主流程参与席不支持时保持 Fail-Closed 拒收并给 `alternatives`；多席部分支持时向支持席透传图片附件、向不支持席安全剥离并在首轮诚实披露未附图片路径与视觉证据缺口（经 `deliveredOmittedImagePaths` 贯通全链路记账与 `isDelta` 去重），维持 `ask_reply` 瘦身与 `handover`/`resume` 目标重算。
4. **治理跨仓防过拟合（核心横切专项）**：
   - **路径发现与坐标对齐**：严守 7 包 DAG（纯选择器与 `config.workspace` 优先级归 `@ovsr/protocol`，路径解码归 `@ovsr/platform`，账本与复挂坐标归 `@ovsr/sidecar`）；按各入口封闭键统一校验本地绝对路径/`file://`（`dispatch` 仅校验 `projectPath`/`cwd`，Case 校验 4 键），对齐无 `members` 单发路由与 `config.workspace.reuse`；明确 worktree 复挂 `cwdRel` 三态优先级；消除跨盘明确根证据下的同名项目误归属（返 `unmatched` 并披露）；统一三驱动非 Git 子目录检出根回溯；在 Worker 首轮提示词注入轻量路径基准坐标；对齐目录与派发及 `peer-inline.ts` 的实探有效能力口径；
   - **发行包自解释（含 L0 淡化模板叙事）**：以替换压缩方式收拢 `plugin/rules/AGENTS.md`（保留 `buildBundledRulesAgents` 双通道标识约束）、`plugin/skills/overseer/SKILL.md` 与 `tool-schemas.ts`/`tools.ts`，按协作意图给出最短调用范例（L0 淡化模板仪式感），补齐三类审查选型、顾问席显式触发约定、`sourceRunId`/`sourceMode`、能力感知 `imagePaths`、跨会话证据复盘与同仓兄弟会话交接轻打法；
   - **冷启动外部仓验收门禁**：建立架构守卫（禁止发行包引用仓内 `docs/specs/`、卡死规则/Skill 体积上限并校验真实 `tools/list` 分支）与零 OVSR 仓文档的仓外离线冷启动系统测试（覆盖容器根、多根、跨盘、子目录、非 Git、大小写、复挂、同名文件冲突、空账本、混排图片与 Wave 1–2 能力）。

### 明确非目标
- **严禁纳入**个人模型匿名横评 / 考评 Skill / LLM Eval Harness；
- **移出独立专项（不往旧模板打补丁）**：显式「独立首审 + 同席增量复核」及 `CompiledTurnSpec` 正交化已单列至 `docs/inbox.md` 的「受限 L1 原语化专项」，本 Plan 不修改 `review_loop`/`consult` 既有盲审隔离与 `ephemeral` 语义，亦不新增 `reviewContinuity` 或 `reviewSessionPolicy`；
- **严守核心红线**：保持精确 10 个规范 MCP 工具、10 个 `query` 视图、4 表 `STRICT` SQLite Schema（零 DDL 变更）、11 文件静态发行包、7 包单向 DAG（`mcp` 严禁依赖 `sidecar`）、`@ovsr/ui` 精确 29 项纯 `.ts` 运行时导出不变；生产与测试单文件硬上限 `<= 800` 行；
- **严守 `docs/inbox.md` 暂缓规则**：不建全局 `brain/` 会话扫描器，不将 `conversationId` 归属视为写锁授权或跨案强停依据；不引入通用 CLI 模板、PTY、步骤数组或自动调度队列（UNC/NTFS ADS 与 MSIX `WindowsApps` 专项继续归 `docs/inbox.md` 原专项）。

---

## 非 UI 协议与状态机契约表（原型预审）

### 契约 A · ACP 窄权限放行、假阳性夹具与空回仲裁（Wave 1）

| 输入场景 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| `tests/support/fake-acp-worker.ts` 收到 `session/request_permission` 响应（含 `session/new` 与 `session/resume` 共享 MCP 提取） | 仅在 `result.outcome.outcome === 'selected'` 且命中 `allow_once` `optionId` 时才执行 MCP `ask_peer` 调用；`reject_once`/`cancelled` 返回工具拒绝错误并确保零子 Run | 禁止无视权限响应直接调用 MCP 造成测试假阳性；禁止 `session/resume` 漏提 `mcpServers` |
| 已注入 `ovsr-peer`、`reqSessionId === sessionId`、命中实证形态 ①（`name === "call_mcp_tool"` + 闭合 `rawInput` `{ServerName:"ovsr-peer",ToolName:"ask_peer",Arguments}` + `args` 深度一致 + 禁 `edit`/`delete`/`move`，允许实证 `kind === "execute"`）或形态 ②（必须含结构化 `name`/`toolName`，禁 `edit`/`delete`/`move`/`execute`，`toolCallMetaById` 仅补缺、冲突即拒）且 `to ∈ allowedTargets`、存在 `allow_once` | `evaluateAcpPermissionRequest` 返回 `allow_once`；子 Run 经 `/v1/peer-ask` 脱离父队列完成并回流父回合 | **禁止仅凭 `title`（含 `title: "ovsr-peer/ask_peer"`）独立认证工具身份**；禁止对非形态 ① 或非 `ovsr-peer/ask_peer` 放开 `kind === "execute"`；禁止放行 `edit`/`delete`/`move` 或参数/服务名冲突调用 |
| 其他工具或未命中窄白名单（含他服同名 `ask_peer`）触发权限请求 | 维持两级分流：`reject_once`（连续 5 / 累计 15 双阈值）→ 超限或缺选项走 `cancel_and_stop` | 禁止扩大白名单或启用 `reject_always` |
| ACP 处于既有正常 `end_turn` 完成分支（已干净停稳，保留 `blockedReason`/未停稳/取消/缺终帧更高优先级），且锁存前完整 `textChunks.join('')` 去空白为空 | **读轮（`access === 'read'`）**：结为 `status: 'failed', reason: 'empty_output'`（`result` 保留 `originalStatus: 'completed'`、`originalReason` 与已有 `warnings`）；**写轮（`access === 'write'`）**：若存在 `missing_baseline_commit` 仍优先落 `unknown/missing_baseline_commit`（保留原始终帧诊断）；隔离工作树已有实证冻结改动（`frozen.hasChanges`）时允许 `decideReworkSettlement` 合法推进；无冻结改动且空正文时再按空回失败处理 | 禁止因提前判 `failed/empty_output` 绕过 `agy-acp.ts` 的 `missing_baseline_commit` `unknown` 留锁；禁止截断合法的 `frozen.hasChanges` 无文本返工交付；禁止忽略纯动作围栏、工具前正文或晚到分片 |

### 契约 B · 盲转非盲首次公开 `delta` 协作者指引补注与闭合记账（Wave 1）

| 输入场景 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| `salon_blind` 首轮（`isFormalBlind = true`） | `buildActionGuide` 省略 `ovsr-peer/ask_peer`、`canAsk`、`canHandover`；`deliveredPeerGuide` 不写入 `true` | 禁止在盲审轮泄露协作者白名单或直连指令 |
| 首次进入非盲 depth-0 `delta` 回合（含 `salon_blind → salon_turn#1`、`ask_return` 属 depth-0）且连续链内无已交付指引 | `buildActionGuide` 补注一次 `ovsr-peer/ask_peer`（或回合末 `ask_peer`）+ `canHandover` 白名单；经 `resolveUnifiedContext` → ACP/Codex 补丁 → Store 闭环，**仅成功 `markStartedTx` 首次落账 `binding.deliveredPeerGuide = true`** | 禁止因 `resolveUnifiedContext` 重建对象丢键；禁止 `onStarted` 失败后由 `applySettledRunRowInTx` 回写投递键；禁止 `onBound`/`onBeforeSend`/启前失败提前写键 |
| 后续公开轮（`salon_turn#2+` 或 `implement → rework`） | 查 `hasDeliveredPeerGuide`：仅认显式 `deliveredPeerGuide === true`，或历史缺键时的**已交付、非盲、depth-0 的 `full` 回合**（显式 `false` 永不回退，排除 `handover`/`ask_reply`/轮内子 Run）；已交付则仅保留阶段动作与 `ask_human` | 禁止把旧版 `salon_turn#1(delta)` 当成已交付指引造成旧链漏注；禁止向 `ask_reply`/`isInlineChild`/`handover` 注入直连白名单 |

### 契约 C · 按成员能力感知的 `imagePaths` 投递（Wave 2）

| 输入场景 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| `imagePaths` 原始元素含控制字符或纯空白 | 在 `validation-primitives.ts` 提前 `trim` 之前对原值校验控制字符（区分纯空白与合法含空格路径），并在 `intent.ts` 二次兜底报 `INVALID_INPUT` | 禁止因提前 `trim` 吞掉控制字符或误拒合法含空格本地路径 |
| `single` 派发携带 `imagePaths` 但实探有效能力 `supportsImages === false` | Fail-Closed 报 `UNSUPPORTED (supportsImages)` 并附 `alternatives` | 禁止单发静默忽略图片 |
| 多成员 Case 携带 `imagePaths`，编译后 `plan.participants`（普通 `consult` 全员、全顾问 `salon` 全员、常规 `salon`/`review_loop` 仅参与席，不含 standby `advisor`）实探有效 `supportsImages` 全为 `false` | Fail-Closed 报 `UNSUPPORTED (supportsImages)` 并列出缺失参与席与 `alternatives`；保留全部逐席可用性、worktree、resume 强检 | 禁止仅靠不会自动上场的 standby `advisor` 支持即放行；禁止以 `buildWorkerExecutionSnapshot` 静态能力替代实探交集 |
| 多成员 Case 携带 `imagePaths`，`plan.participants` 中至少 1 席实探 `supportsImages === true` 且混排不支持席 | 允许建案与 `handover`；支持席透传 `images` 走完整 `agy-acp-images.ts` 握手/格式/体积强校验（保留 `preStartBlocked`）；不支持席剥离 `images`/`imagePaths` 并在首轮 `prepareCaseContext` 注入 `[未附图片附件说明]`（含消毒路径与视觉证据缺口，`deliveredOmittedImagePaths` 经 `resolveUnifiedContext` 仅 `onStarted` 落账并在 `isDelta` 去重）；`handover`/`resume` 按实际目标席实探能力重算投递规则 | 禁止向不支持驱动投递图片块或静默吞图；禁止自动换槽或把图片并入 `entryPaths`；禁止向 `ask_reply` 复制父图片或注图说明；禁止从 Case 配置复活已剥离图片；禁止豁免非法图片或握手失败拒收 |

### 契约 D · 跨仓路径发现、坐标一致性与发行包自解释（Wave 2–3）

| 输入场景 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| MCP 入口传相对路径选择器，或 `roots/list` 返回远程 `file://host/` URI | 按各入口合法封闭键校验（`dispatch` 仅校验 `projectPath`/`cwd`，Case 校验 4 键）统一执行 `assertAbsoluteLocalPathOrFileUri` 报 `-32602`；`roots.ts` 复用 `platform/layout.ts#decodeLocalPathOrFileUri` 拒收远程主机 URI 并补齐 `WORKSPACE_AMBIGUOUS` 指引 | 禁止扩展 `DISPATCH_KEYS` 引入非单发键；禁止直接 `fileURLToPath` 放过远程 `file://host/` |
| 无根宿主仅传 `config.workspace: { mode: 'reuse', workspaceId }`（含无 `members` 单发路由与多席路由） | 纯选择器及 `config.workspace` 优先级归 `@ovsr/protocol` 供 `mcp/submit-wait.ts` 与 `sidecar/service.ts` 共享（严守 `mcp` 不依赖 `sidecar`），单发与多席一致消费 `config.workspace` | 禁止 `mcp` 导入 `sidecar`；禁止 MCP 跳过 roots 后 `#handleDispatch` 忽略 `config.workspace` |
| worktree 复挂（`mode: 'reuse'`）遇到显式子目录、显式仓根、省略路径三种输入及后续 `resume` | 统一复挂坐标优先级：① 显式传入该 worktree 内合法子目录 → 采用该 `cwdRel`；② 显式传入仓根 → `cwdRel='.'`；③ 省略路径或进入 `resume`/同案后继轮 → 优先消费 Case 冻结坐标，缺失再回落 workspace `lifecycle.cwdRel`；保留作者树只读隔离与原检出身份 | 禁止单发、多席建案与 `case-launch-context` 各自推导导致同名文件误读 |
| 外部仓存在与他盘历史项目同基名的目录（存在明确异盘根证据） | `codex-gpt-protocol.ts` 返回 `unmatched`（理由 `desktop_project_unmatched`）并披露，保留真实执行 `cwd` | 禁止跨盘按目录基名静默误关联到他盘项目 |
| 三驱动在非 Git 子目录（含驱动直连显式 `cwdRel`）执行 `sourceRunId` 检出兼容核验 | 经 `driver-source-context.ts` 共享检出根推导，严守 `workspace.ts` 的 `git`/`non_git`/`unknown` 边界 | 禁止三驱动检出坐标漂移；禁止借 `repoKey` 放宽同检出限制 |
| 任意外部仓首轮装配 Worker Prompt，以及 `projects(includeWorkers:true)` 目录与 `peer-inline.ts` 能力判定 | 首轮 `prepareCaseContext`（经拟新增 `source-context-notes.ts`）注入 1 行实际工作目录、相对检出偏移与路径基准（纯指针、不读文件、不扩 `scope`）；`workers.ts` 目录与 `peer-inline.ts` 统一对齐实探有效能力交集；`plugin/rules/AGENTS.md`（保留双通道标识）与 `SKILL.md`（L0 意图优先）零引用 `docs/specs/` | 禁止在多仓容器根自动扫子仓或猜最近项目；禁止目录能力与派发/直连实探漂移；禁止在发行包文档出现仓内 `docs/specs/` 引用 |

---

## 容量预检与结构拆分守则（硬上限 `<= 800` 行）

| 目标文件（生产与高危测试） | 现行行数 | 余量 | 拆分与控行策略 |
| :--- | :---: | :---: | :--- |
| `packages/drivers/src/source-context-helpers.ts` | 784 | 16 | **禁止扩容**；未附图片说明与首轮坐标锚点抽入拟新增 `packages/drivers/src/source-context-notes.ts` |
| `packages/sidecar/src/dispatch-context.ts` | 777 | 23 | 仅 `<= 8` 行接线；复挂坐标归入 `case-launch-context.ts`（222 行）或拟新增 `packages/sidecar/src/workspace-coords.ts` |
| `packages/drivers/src/acp-lifecycle.ts` | 764 | 36 | 仅 `<= 6` 行透传 `update` 至 `upsertToolCallMeta` |
| `packages/sidecar/src/workers.ts` | 757 | 43 | 精准对齐实探有效能力交集（净增 `<= 20` 行） |
| `packages/drivers/src/acp-lifecycle-helpers.ts` | 751 | 49 | 空回仲裁 + 投递键净增 `<= 25` 行；超 775 时先迁 `dispatchAcpServerRequest` 至 `acp-permission.ts`（539 行） |
| `packages/drivers/src/source-context.ts` | 739 | 61 | 调用 `source-context-notes.ts` + `resolveUnifiedContext` 透传新键，净增 `<= 25` 行 |
| `packages/sidecar/src/case-engine-multi.ts` | 727 | 73 | 委托拟新增 `packages/sidecar/src/image-delivery-policy.ts`，净增 `<= 20` 行 |
| `packages/sidecar/src/service.ts` | 713 | 87 | 消费 `@ovsr/protocol` 拟新增选择器辅助模块 `workspace-selector.ts`，净增 `<= 20` 行 |
| `packages/sidecar/src/service-case-multi.ts` | 702 | 98 | 委托 `image-delivery-policy.ts` 与共享坐标模块，净增 `<= 20` 行 |
| `tests/unit/drivers/wave2-3-acp-hardening.test.ts` / `tests/integration/inbox-cleanup-wave3.test.ts` / `wave1-runtime-hardening.test.ts`（单测+集成） | 792 / 794 / 784 / 782 | 6–18 | **仅做就地语义修订，禁止向上述高危测试文件追加新用例**；全部新增独立场景另建专门测试文件 |

---

## 分波清单（Waves）

### Wave 1 · P0 实机双缺陷治理（假阳性夹具 + 实机抓包 + 窄权限 + 空回仲裁 + 首轮公开白名单）
- [x] **1.1 修复假阳性测试夹具 + 隔离实机抓包**：更新 `tests/support/fake-acp-worker.ts`（严格按 `result.outcome` 判定 `allow_once` 才调用 MCP，拒绝时零子 Run；`session/resume` 复用 `session/new` 的 `mcpServers` 提取逻辑）；在 `--profile=next` 仓外临时目录运行隔离实机探针，采集真实 `agy acp` 挂载 `ovsr-peer` 触发 `ask_peer` 时的脱敏 `session/update(tool_call)` 与 `session/request_permission` 原始线缆结构并写入 `docs/plan-collaboration-portability-notes.md`。
- [x] **1.2 窄权限白名单与 `_meta` 缓存补齐**：更新 `packages/drivers/src/acp-permission.ts`（`AcpToolCallMeta` 缓存 `_meta`；彻底禁止仅凭 `title` 独立认证工具身份，包括带服务名前缀标题；基于实证载荷扩展 `extractVerifiedPeerArgs` 并严守服务/参数/目标/危险 `kind` 全约束）与 `packages/drivers/src/acp-lifecycle.ts` 最小接线；修订 `tests/unit/drivers/acp-core-and-images.test.ts` 正例形态，并拟新增 `tests/unit/drivers/acp-peer-permission-and-empty-output.test.ts` 覆盖实证载荷、伪标题拒收与负例回归（不撑爆 `wave2-3-acp-hardening.test.ts`）。
- [x] **1.3 ACP 空回拦截与 `missing_baseline_commit` 优先级保护**：更新 `packages/drivers/src/acp-lifecycle-helpers.ts#arbitrateAcpOutcome` 与 `packages/drivers/src/agy-acp.ts`（仅在既有正常 `end_turn` 完成分支按完整 `textChunks.join('')` 判定空回；读轮空回结 `failed/empty_output`；写轮确保 `missing_baseline_commit` 优先落 `unknown` 且不截断 `frozen.hasChanges` 合法返工交付；保留 `blockedReason`/未停稳/取消/缺终帧优先级与原始诊断）；在 `acp-peer-permission-and-empty-output.test.ts` 与 `tests/integration/w2a-rework-regressions.test.ts` 补全回归。
- [x] **1.4 `salon_blind → salon_turn` 首轮公开白名单补注与闭合记账**：贯通 `packages/protocol/src/drivers.ts`（`deliveredPeerGuide`）、`packages/drivers/src/source-context.ts#resolveUnifiedContext`、`packages/drivers/src/acp-lifecycle-helpers.ts`、`packages/drivers/src/codex-gpt-protocol.ts`、`packages/store/src/writes-primitives.ts`（`DELIVERED_BINDING_KEYS` 且防 `applySettledRunRowInTx` 在 `onStarted` 失败后回写）、`packages/sidecar/src/session-reuse.ts#collectResumeDeltaChain`（缺键回退仅认已交付非盲 depth-0 `full` 回合，显式 `false` 不回退，排除 `handover`/`ask_reply`/轮内子 Run）与 `packages/sidecar/src/case-prompt.ts#buildActionGuide`/`buildMultiMemberPromptBundle`；修正 `tests/integration/delta-action-guide.test.ts`（补真实记账驱动、验证盲轮隐藏 → 首公开补注 → 次公开省略、以及 `onStarted` 失败不记账回归）。

### Wave 2 · 能力感知 `imagePaths` 投递 + 跨仓路径发现与坐标一致性
- [x] **2.1 能力感知 `imagePaths` 投递**：在 `packages/mcp/src/validation-primitives.ts`（trim 前原值校验控制字符、保留合法含空格路径）与 `packages/protocol/src/intent.ts` 补齐 `imagePaths` 守卫；贯通 `packages/protocol/src/drivers.ts`、`source-context.ts#resolveUnifiedContext` 与 `writes-primitives.ts` 的 `deliveredOmittedImagePaths`（仅成功 `markStartedTx` 记账）；新增 `packages/drivers/src/source-context-notes.ts` 与 `packages/sidecar/src/image-delivery-policy.ts`，按 `plan.participants` 与实探有效能力交集接线至 `source-context.ts`、`service-case-multi.ts`、`case-engine-multi.ts`、`case-prompt.ts`、`dispatch-context.ts`；就地修订 3 组旧集成测试（`inbox-cleanup-wave3.test.ts`、`debt-audit-sidecar-store.test.ts`、`debt-audit-r1-consult-salon.test.ts`，保留 `gate4-r3-regressions.test.ts` 全不支持拒收）并新增 `tests/integration/capability-aware-images.test.ts`。
- [x] **2.2 跨仓路径选择器、复挂坐标与跨盘/非 Git 一致性**：
  - 新增 `packages/protocol/src/workspace-selector.ts`（纯选择器解析与 `config.workspace` 优先级，供 `mcp/submit-wait.ts` 与 `sidecar/service.ts` 共享，严守 7 包 DAG），对齐 `service.ts` 无 `members` 单发路由的 `config.workspace` 消费；
  - `packages/mcp/src/validation.ts` 按入口封闭键统一 `assertAbsoluteLocalPathOrFileUri`（不扩 `DISPATCH_KEYS`）；`packages/mcp/src/roots.ts` 复用 `platform/layout.ts#decodeLocalPathOrFileUri` 拒收远程 `file://host/` 并补齐 `WORKSPACE_AMBIGUOUS` 指引；
  - 新增 `packages/sidecar/src/workspace-coords.ts`，统一 `dispatch-context.ts`、`service-case-multi.ts`、`case-launch-context.ts` 的 worktree 复挂 `cwdRel` 三态优先级；
  - 修正 `packages/drivers/src/codex-gpt-protocol.ts` 跨盘明确根证据下返 `unmatched`（`desktop_project_unmatched`）并保留实际 `cwd`，同步更新 `tests/unit/sidecar/wave1-runtime-hardening.test.ts` 与 `tests/integration/wave1-runtime-hardening.test.ts`；
  - 通过 `packages/drivers/src/driver-source-context.ts` 统一三驱动非 Git 子目录显式 `cwdRel` 检出根回溯（新建 `tests/integration/cross-repo-paths-and-coords.test.ts` 回归）；
  - 通过 `source-context.ts` + `source-context-notes.ts` 为首轮 Prompt 增加 1 行实际工作目录、相对检出偏移与路径基准；
  - 对齐 `packages/sidecar/src/workers.ts` 目录能力与 `packages/sidecar/src/peer-inline.ts` 的实探有效能力交集。

### Wave 3 · 发行包自解释（含 L0 淡化模板）、冷启动防过拟合门禁与活体 Spec 收口
- [x] **3.1 发行包三层自解释收口（含 L0 淡化模板叙事）**：
  - 精炼更新 `plugin/rules/AGENTS.md`（硬守 `<= 12` 行 / `<= 2.5 KiB`，严守 `buildBundledRulesAgents` 与 `gate6-release-and-takeover.test.ts` 双通道标识约束，保留目录查、按需读 Skill、目标业务仓显式 `projectPath` 与红线）；
  - 以替换压缩更新 `plugin/skills/overseer/SKILL.md`（硬守 `<= 80` 行 / `<= 12 KiB`，按协作意图给最短范例实现 L0 淡化模板，补齐三类审查选型、顾问席显式触发约定、`sourceRunId`/`sourceMode`、能力感知 `imagePaths`、跨会话证据复盘与同仓兄弟会话交接轻打法，严守 `inbox.md` 暂缓边界）；
  - 共享 `packages/protocol/src/tool-schemas.ts` 与 `packages/protocol/src/tools.ts` 字段描述，消除 `dispatch`/`case`/`submit_wait` 漂移，明确区分 `query(projects)` 历史列表与当前工作区。
- [x] **3.2 防过拟合离线门禁（架构守卫 + 仓外冷启动系统测试）**：
  - 新增 `tests/architecture/plugin-surface-guard.test.ts`：卡死 `plugin/rules/AGENTS.md` 与 `SKILL.md` 行数/字节上限，检验真实 `tools/list` 各分支字段描述完整性，严禁出现 `docs/specs/` 等仓内专属文档引用；
  - 升级 `tests/system/gate2-bundle-acp.test.ts`（改为真实业务入口文件）并新增 `tests/system/cross-repo-cold-start.test.ts`：在仓外零 `AGENTS.md` / 零 `docs/specs/` / 零 `node_modules` 环境中运行真实 11 文件静态包 + 空账本 + 同名冲突业务文件，覆盖容器根、多根、跨盘、子目录、非 Git、大小写、复挂、混排图片与 Wave 1–2 新能力。
- [x] **3.3a 活体 Spec 同步与收件箱精准清理**：
  - 同波更新 `docs/specs/drivers.md` 与 `docs/specs/case-protocol.md`（回写长期决策与锚点）；
  - 同步清理 `docs/inbox.md` 第 15 行已完成的远程 `file://host/` 子项（保留其余 MSIX/UNC/ADS 项）。
- [x] **3.3b 独立收尾提交**：全量离线门禁 + `--profile=next` 仓外隔离实机确认通过后，独立收尾提交 `git rm` 清理 `plan` 与 `notes`。

---

## 验收标准

### 自动验证（CI 离线全绿门禁）
- [x] `pnpm run typecheck` 通过（三层 `tsconfig` 零错误，含 `@ovsr/ui` `types: []` 与精确 29 项纯 `.ts` 导出守卫）
- [x] `pnpm run version:check` 与 `pnpm run test:spec` 通过
- [x] `pnpm run check:capacity` 全变更生产/测试文件均严格 `<= 800` 行
- [x] `pnpm run test:all` 全量通过（含 `architecture` + `unit` + `integration` + `system`，含新增 `acp-peer-permission-and-empty-output`、`capability-aware-images`、`plugin-surface-guard` 与 `cross-repo-cold-start`）
- [x] `pnpm run build` 通过（11 文件静态单层包、零 `node_modules`、`metafile`/AST 守卫全绿）

### 人工 / 隔离实机确认（`--profile=next` 独立数据与仓外空白目录）
- [x] **实机 1（P0-1 + P0-2）**：在仓外独立临时 Git 仓用 `--profile=next` 跑通 `salon(blind_parallel)` 含 `agy-expert` + `gpt-expert` + `advisor`：验证首轮盲隔、次轮收到顾问白名单、`agy-acp` 真实调用 `ovsr-peer/ask_peer` 获窄放行成功拿到答复（零权限拒收、零空回伪完成）。
- [x] **实机 2（P1 混排图片）**：在仓外目录携带真实 PNG 发起混排 `agy-expert` + `gpt-expert` `consult`：验证 `agy-expert` 正常读图、`gpt-expert` 收到诚实未附图片说明且不报错拒收。
- [x] **实机 3（仓外冷启动基线）**：在无 `AGENTS.md` / 无 `docs/specs/` 的外部空白目录核验目录发现、首次派发、恢复与零误授权/零盲审串卷，记录观测结果至 `docs/plan-collaboration-portability-notes.md`。
- [x] **零干扰核验**：确认现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`、现役 `overseer-v4.sqlite` 与 `~/.gemini/config/config.json` 只读 stat 零变更（`host-readonly` 模式下外部 `codex` CLI 运行期自行刷新 `~/.codex` 目录 `mtimeMs`，OVSR 零写入 `~/.codex`）。
