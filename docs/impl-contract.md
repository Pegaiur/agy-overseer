# AGY Overseer v4.0 工程实现契约

> **定位**：面向 **Antigravity Desktop App** 的单人开发者本地异构团队协作层——保留 v3.0 底层竞态护城河（SQLite 单写、幂等、8s 停稳取证、分段等待、11 文件纯静态包），重构领域模型为 **`Case + Workspace + Run + Post` 四表三态**。  
> **版本状态**：v4.0 精简协作架构已合入 `main`，现行版本 **`4.2.0`**（`package.json`、`src/shared/primitives.mjs`、`plugin/plugin.json` 三处通过 `scripts/version.mjs` 保持严格一致）。  
> **契约规模**：**3 个注册驱动（`agy-acp` / `codex-gpt` / `hermes-acp`）、10 个全量暴露 MCP 工具（`overseer_case` 替代 `overseer_salon`）、8 个业务 IPC `OPS`（`READ_OPS` 4 / `WRITE_OPS` 4）、10 个 `overseer_query` 视图、独立 `overseer-v4.sqlite` 四表（`SCHEMA_VERSION = 5`）**。  
> **平台与验证声明**：Windows Antigravity Desktop App 为首要验证平台；**非 Windows 平台尚未实机验证**。**Hermes ACP 驱动已完成 Windows 实机与全链路验证（默认继承用户 Hermes home + 注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥，仅显式指定 `hermesHome` 时覆写 `HERMES_HOME`）**（本机缺失可执行文件时诚实返回 `available: false / executable_not_found`）。

---

## 1. 信任边界与纯竞态定位

1. **权限归位宿主**：目录访问、文件读写、工具与命令审批均交由 Antigravity Desktop / Codex / Hermes 宿主 Harness 负责。OVSR 不维护项目白名单、权限档位、`host-policy.json`、ACL 校验或宿主身份门禁。
2. **仅保留两项非权限防呆**：
   - `hasWorkerRoleEnv(env)`：`Boolean(env?.AGY_OVERSEER_WORKER_ROLE?.trim())`，仅非空非空白值拦截防递归（空串/纯空白放行）；`run-mcp.mjs --mode=peer` 仅暴露单工具 `ask_peer`（绑当前 `runId` 与临时 token，不暴露任何主持工具、不自启 Sidecar）。
   - 本地 IPC `instanceId`：仅绑定 `127.0.0.1`，请求/响应关联 `instanceId`，防 Sidecar 轮换串台。
3. **环境变量黑名单清洗**：`src/platform/fs-security.mjs` 中 `buildWorkerEnv` 仅剔除 `ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_LS_ADDRESS`、`PLUGIN_*` 及 `STRIP_CODEX_ENV_RE` 匹配项，并注入 `AGY_OVERSEER_WORKER_ROLE`。
4. **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。

---

## 2. 4 表 3 态数据库（`overseer-v4.sqlite`，`SCHEMA_VERSION = 5`）

- 独立数据库 `PLUGIN_DATA/overseer-v4.sqlite` 与产物目录 `PLUGIN_DATA/runs-v4/`；旧 `overseer-v2.sqlite` 离线只读归档，不常驻双引擎共存。
- 四张 `STRICT` 表（`src/store/cases-schema.mjs`）：
  1. `cases`：三态 `running / waiting / closed`，四模板 `single / consult / review_loop / salon`，含 `revision`、`segment`、`remaining_runs`、`return_holds_json`、`current_v`、`current_q`。
  2. `workspaces`：物理 `checkout_key` 唯一键、`kind ('direct' | 'worktree')`、`owner_case_id`、`writer_run_id`、`base_commit`、`lifecycle_json`。
  3. `runs`：`UNIQUE(trigger_post_id, member_id)`，含 `session_key` / `memory_key` 活跃部分唯一索引、`execution_json`、`binding_json`、`result_json`、`released_at`。
  4. `posts`：七类只追加消息 `control / delivery / solicit / reply / ask / handover / broadcast`，含 `request_id` 跨端幂等唯一索引、`(source_run_id, kind)` 唯一索引、`(ref_post_id, from_member)` 答卷去重、`broadcast(ref_post_id)` 齐卷唯一索引。
- **单发最小写入**：`dispatch(input)` 归一化为 `startCase(template='single', maxRuns=1)`，首次受理短事务仅写 1 行 `cases` + 1 行 `posts(control)` + 1 行 `runs(starting)`。
- **跨端幂等重放**：`actor_subject` 与 `conversation_id` 降级为展示标签，仅比对 `canonicalIntent` 与冻结 `cwd`（换目标报 `REQUEST_CONFLICT`）。
- **Workspace 原树保留与重挂**：写锁使用 `WHERE id = ? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id = ?)`，失败返 `BUSY`；写 Run 正常停稳仅清 `writer_run_id`，`waiting` 期间保留 `owner_case_id` 防其他委托借空档改写；崩溃 `recover()` 记 `unknown / handle_lost` 且**不清空未核实 `writer_run_id` / `session_key` / `memory_key`**，由用户确认停稳后经 `overseer_case(action='release')` 按原 `runId` 显式清除。
- **单一盲审可见性过滤**（`src/store/visibility.mjs`）：凡 `solicit` 标记 `independentReview: true` 的答卷及评审 Run，在对应 `broadcast(ref_post_id = Q)` 落账前，对全部读取路径（`list` / `status` / `detail` / `artifact` / `case_detail` / `board_list` / `board_detail`）统一屏蔽 `preview`、`reportPreview`、路径与切片，仅展示执行进度。

---

## 3. 10 工具契约、`IPC_MAJOR = 4` 与 `overseer_case`

- **`IPC_MAJOR = 4`**，`IPC_FEATURES = ['workspace_v4', 'cases_v1', 'case_expected_revision', 'workers_hot_reload', 'atomic_drain']`；`ctl/sidecar-client.mjs` 与 `mcp/ipc-client.mjs` 将 `ipcMajor === 3` 纳入合法旧代识别，共用 `evaluateLegacyIdleForTakeover` 门禁（旧代缺失明确数字型 `awaitingSalons` / `activeRuns` / `activeSalons` 时严禁按 `?? 0` 放行自动轮换，一律返回 `BUSY` 提示先核实并手工排空，仅在明确 `=== 0` 时允许自动接管）。
- **IPC 8 个业务操作**：`READ_OPS`（`open_board` / `query` / `board_list` / `board_detail`）+ `WRITE_OPS`（`dispatch` / `case` / `stop` / `open_scene`）。
- **MCP 恒列 10 工具**：
  - 5 个无头共用核心：`overseer_dispatch`、`overseer_case`、`overseer_query`、`overseer_stop`、`overseer_wait`
  - Desktop 2 个增强：`overseer_open_board`、`overseer_submit_wait`（保留 `background: "always"`）
  - Desktop 3 个 App 私用（`visibility: ["app"]`）：`overseer_board_list`、`overseer_board_detail`、`overseer_open_scene`
- **`overseer_case` 5 动作**：`start`、`pause`、`resume`（推进 `segment += 1`，旧段返 `superseded`）、`close`、`release`（显式释放 `unknown` 遗留写/会话/记忆占位）。
- **`overseer_query` 10 视图**：`list`、`detail`、`status`、`artifact`（`runId` 或 `postId`）、`request`、`projects`、`reconcile`、`case_list`、`case_detail`、`case_status`。
- **`overseer_stop`**：`{ requestId, runId }` 或 `{ requestId, caseId, expectedRevision? }`（两条分支均必填 `requestId` 并写入 `posts(kind='control')` 幂等落账，重放返回原停止回执不误停后续新段，换目标或换 `expectedRevision` 报 `REQUEST_CONFLICT`）；先冻结推进再按 `capabilities.stop` 逐一中断在途子 Run，诚实返回 `unresolvedRunIds`。
- **`overseer_board_list`**：支持运行分页游标 `cursor` / `nextCursor` 与委托独立分页游标 `casesCursor` / `casesNextCursor`。
- **`overseer_wait`**：支持 `run` / `case` 目标与 `requestIds`，状态收口为 `pending | settled | awaiting_human | superseded | error`。

---

## 4. Worker 直连通信与 Capability Driver

1. **全运行时回合末 `ovsr-action`**（`src/shared/peer.mjs` + `src/sidecar/peer.mjs`）：`ask_peer`、`handover`、`ask_human`、`complete`；仅限名册预授权对象、深度固定为 1、同树交棒前任停稳后生效、盲审中禁止临时互通；问 N 人预扣 `N + 1`（返航额度入 `return_holds_json`）。
2. **可选 ACP 轮内单工具 `peer-mcp`**（`src/mcp/peer-server.mjs` + `plugin/runtime/run-mcp.mjs --mode=peer`）：多成员模板默认 `peerMode: 'inline'` 且内置 ACP 槽位（`worker`/`heavy-worker`/`agy-expert`）默认 `inlinePeer: true`（`single` 默认 `end_turn`，`custom-*` 默认 `false`），受 `member.inlinePeer !== false`、`canAsk` 非空、深度 `< 1`、非盲审与驱动能力约束（不支持时静默回落回合末 `ovsr-action`）；在父 `runQueues` 外等待，默认超时 `90s`，父停止时级联中断子 Run。
3. **公共 ACP 与三平级驱动**（`src/adapters/acp-transport.mjs`、`acp-session.mjs`、`driver-registry.mjs`）：平级注册 `agy-acp`、`codex-gpt`、`hermes-acp`。`workers.json` 升为 `schemaVersion: 2`（内存兼容 v1），支持全部内置槽位（`worker` / `heavy-worker` / `agy-expert` / `gpt-expert`）覆写 `adapter` 指派任意已注册驱动（下游 `role`/`mode`/`capabilities`/`model`/`effort`/`memoryScope`/`inlinePeer` 与派发参数边界一律按生效 `adapter` 计算与校核；改绑 `hermes-acp`/`codex-gpt` 缺省归 `null`，改绑 `agy-acp` 须显式提供有效 `model`/`effort`，改绑不支持 `inlinePeer` 的驱动缺省归 `false`）、可选顶层 `driverPriority`（有序无重复子集或全量，未列按默认顺序补齐；仅用于目录稳定排序与不可用报错 `alternatives` 推荐，严禁自动降级换档）、`memoryScope`（`run`/`case`/`project`/`worker`）与 `inlinePeer`；Sidecar 对 `workers.json` 保持严格只读并做局部坏槽位/坏 `adapter`/坏 `driverPriority` 容错隔离。
4. **Hermes ACP 驱动与诚实状态**（`src/platform/hermes-exe.mjs` + `src/adapters/hermes-acp.mjs`）：默认继承用户 Hermes home 并注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 实现会话级隔离（保留逻辑 `memoryKey` 互斥，绝不新建空目录或复制用户凭据；仅显式传入 `hermesHome` 时覆写 `HERMES_HOME`）；默认 RPC 超时 `45s`，模型支持唯一 `provider:model` 后缀匹配并对齐 `config_drift`，写任务默认请求 `edit_approval_policy="workspace_session"`、只读任务保持/恢复 `"ask"`，未安装 CLI 时诚实报 `available: false / executable_not_found`。
5. **原树重挂与 `scope` 裁剪冻结**（`src/adapters/worktrees.mjs` + `source-context.mjs`）：`attachExistingWorktree()` 仅核验既有工作树不建新树、不清理未提交改动；`scope` 非空时仅对 `inScope` 路径生成补丁与冻结新增文件，并保留 `outOfScope` 清单供审阅披露。

---

## 5. 纯 Node 进程树停稳、统一静态包与看板 UI

- **纯 Node + `taskkill /T /F` 8s 四阶段停稳**（`src/platform/process-tree.mjs`）：优雅取消 `4s` + 强杀观察 `3s` + 收尾 `1s`，统一 6 键 `stopEvidence`，`endTurnReceived` 锁存防晚到停止覆盖。
- **统一 11 文件纯静态单层包**：`scripts/build.mjs` 输出单文件 `plugin/dist/board.html` 与 `dist/agy-overseer/`（含随包按需配置手册 `skills/overseer/workers-config.md`）；`scripts/release.mjs` 装配同构 `dist/release/agy-overseer-v<version>-win-local.zip` 并经 `verifyReleaseArchive` 验包（零 `.exe`、零 `node_modules`、零非 `node:*` 外部导入、零个人本机路径泄漏、无 `disabled` 字段）。
- **看板 UI 8 模块**（`src/ui/`）：`board.mjs`（精确 4 导出）、`state-store.mjs`、`controller.mjs`、`shell.mjs`、`run-card.mjs`、`case-card.mjs`（替代退役的 `salon-card.mjs`）、`primitives.mjs`、`markdown.mjs`（零改动）。严禁导入 `contract.mjs`/`tool-defs.mjs`/`case.mjs`/`peer.mjs`/`paths.mjs`；`dist/board.html` 内联脚本严禁出现 `overseer_dispatch`、`overseer_salon`、`overseer_case`、`overseer_wait`、`overseer_submit_wait`。
- **单向依赖分层**：`shared → platform → store → adapters → ctl → sidecar → mcp → ui`。
- **错误码清单**（`ERROR_CODES`）：`WORKSPACE_REQUIRED`、`WORKSPACE_AMBIGUOUS`、`NOT_FOUND`、`REQUEST_CONFLICT`、`STALE_CONTROL`、`BUSY`、`SIDECAR_OFFLINE`、`UNSUPPORTED`、`TOO_LARGE`、`INVALID_INPUT`。
