# plan-win-fs-path-hardening — Windows 路径身份、命令环境、原子 FS 与多轮信号生产治本

> 状态：施工中

> 分支：`plan/win-fs-path-hardening`（基于 `next @ 7e6bd77`，衔接已合入的分支 A `plan/test-ci-stability`）。
> 本文档依据 `AGENTS.md` Tier 2 准入规则、异构架构沙龙联合定稿与 `next @ 7e6bd77` 一手源码核实起草（并已吸纳盲审意见修订）；评审通过切为施工中后方建配对笔记并逐波施工。

---

## 1. 背景与一手源码核实纠偏

分支 A（`plan/test-ci-stability`）已于 `7e6bd77` 完成测试确定性隔离、系统测试流式 UTF-8 解码与 CI/Release `timeout-minutes` 护栏。本专项（分支 B）聚焦生产侧 4 类结构性根因的治本收口，并在末尾同步开启 Windows CI 中文空格 `TEMP`/`TMP` 与真实路径回归门禁：

1. **物理检出身份、锁快照稳定性与本地路径守卫口径撕裂**：`@ovsr/platform` 内 `layout.ts`、`kernel-mutex.ts` 与 `workspace.ts` 未共享词法规范化（直接互引会形成 `workspace.ts` ↔ `layout.ts` 循环依赖）；`foldFrozenCwdKey` 外层 `fs.existsSync` 短路了 `realpathSafe` 祖先回溯；`decodeLocalPathOrFileUri`/`assertAbsoluteLocalPathOrFileUri` 未在解码后拦截 UNC（含 `file:////server/share` 绕过）与 NTFS ADS，且看板 `overseer_board_list` 独立 `projectPath` 路径（`packages/mcp/src/board-mcp.ts:160-164` → `packages/sidecar/src/board-service.ts:217-225,261-266` → `packages/store/src/board-queries.ts:146-195` & `packages/store/src/board-cursor.ts:88-98,148-152`）绕过了普通查询的本地路径守卫；历史 Junction/8.3 工作区在取锁与复挂间（`case-launch-context.ts:148-160` → `worktrees.ts:346,395-426` → `dispatch-context.ts:269-281`）未冻结锁定时物理检出身份，Junction 改指同仓另一 Worktree 时会导致锁定与复挂两端同步漂移且运行中漏拦原检出二次写入；Store 与 Driver 存在两份重复的检出兼容性判定（`source-freeze-helpers.ts:68-92` vs `source-context.ts:404-424`）。
2. **Windows 可执行发现、Git 裸名回退、`.cmd` 封装与大小写无关 Env 缺口**：`executable.ts:147` 仅认 `EACCES` 漏 `EPERM`；`workspace.ts:150,164-175`（`defaultExecGit`）与 `worktrees.ts:199-226`（`getGitExe`）在可执行发现拒收 UNC/ADS 返回 `null` 后仍回退裸 `'git'`，子进程可重扫同一 `PATH` 拉起被拒候选，且 `defaultExecGit` 对本地 `git.cmd` 直调 `execFile` 未统一共享 `.cmd` 封装；`hermes-exe.ts:224-236` 绕开 `spawn-process.ts` 另写缺 `windowsVerbatimArguments` 的 `.cmd` 启动，且 `buildDefaultCommonHermesPaths` `win32` 分支误用 `path.join`；`spawn-process.ts:12-39` 未加 `/v:off` 且对 `%`/`"` 等无法经 `cmd.exe` 无损表达的输入缺 Fail-Closed 拒收；`layout.ts:225-236` 忽略传入 `options.env` 的 `HOME`/`USERPROFILE`/`TEMP`/`TMP`/`TMPDIR` 且大小写敏感读 `PLUGIN_DATA`；`scripts/takeover-helpers.ts:297-299` 直接赋值 `TEMP`/`TMP`/`TMPDIR` 未清 Windows 大小写变体。
3. **Codex 报告正常路径双写与原子 FS 完成契约分层缺失**：托管 Codex 成功路径先在 `codex-gpt-outcome.ts:103` 裸写 `report.md`，再在 `case-engine.ts:625-640` → `dispatch-context.ts:134-200` 二次写同一目标；`lock.ts`（L67 写 `.tmp` 漏在 `try` 清理块外）、`scripts/fs-swap.ts`、`scripts/local-install-swap.ts`、`engine-helpers.ts:148`、`worktree-git-exec.ts:67`、`agy-acp.ts:703`、`scripts/live.ts:513-537` 各自裸写/裸删或重复造轮。
4. **多轮信号串行等待阻塞后继 Run 启动**：`case-engine-multi.ts:489-494` 在拉起 `settled.reservedRunIds` 前串行 `await emitMultiSettlementSignals(...)`。

### 一手源码核实关键发现（指导设计避免踩坑）

| 核实项 | `next @ 7e6bd77` 一手事实 | 设计约束 |
| :--- | :--- | :--- |
| **`packages/platform/src/env.ts` 已存在** | 现存 78L，已导出 `WORKER_ROLE_ENV_KEY`、`buildSidecarEnv`、`buildWorkerEnv`、`hasWorkerRoleEnv`（零内部依赖） | **在既有 `packages/platform/src/env.ts` 原位扩展**纯函数大小写无关读写，非新建文件，同步消除 `executable.ts`/`codex-exe.ts`/`hermes-exe.ts`/`scripts/takeover-helpers.ts`/`scripts/live.ts` 局部重复实现 |
| **Store 写事务零同步 `realpath` I/O 与锁期冻结物理身份（零 DDL）** | 全仓共 9 处涉及工作区锁/查找/预留/幂等重放的 `BEGIN IMMEDIATE` 写入口（`writes-start-run.ts`、`writes-worker.ts` ×2、`writes-case-open.ts`、`writes-case-multi.ts`、`writes-case-reserve.ts`、`writes-case-step.ts`、`writes-advance.ts`、`writes-inline-peer.ts:200-230`）；其中 4 处幂等重放现存代码仍在事务内调 `foldFrozenCwdKey(storedPayload['frozenCwd'])`；且 `case-launch-context.ts:156` 直接拿可变 `ws.checkoutRoot` 构造 `expectedLockedCheckout`，历史来源读取（`source-freeze-helpers.ts:126-129,488-496`、`case-prompt-required.ts:648-662`）亦直取共享工作区行，若 Junction 改指将导致锁端/复挂端同步漂移及锁释后历史来源错归另一检出 | **① 事务外预解析**：全部 `realpathSafe`/`foldFrozenCwdKey` 前置到 `runImmediateTransaction` 之前生成只读 `pathAliases`，事务内物理零 `fs.*` 调用且禁 `~` 猜测；**② 零 DDL 冻结 `t0` 物理身份**：加锁/预留时刻 `t0` 将解析出的不可变物理根/键落盘至 `workspaces.lifecycle_json`（`lockedPhysicalCheckoutRoot`/`lockedPhysicalCheckoutKey`/`lockedPhysicalAnchor`，锁或归属有效期内不可改写）及 `runs.input_json.expectedLockedCheckout`（覆盖 direct、worktree、只读 reuse 及 `writes-inline-peer.ts` 预留子 Run，同时严守 `peer-inline.ts` 零改动冻结），运行中重叠检测守住冻结 `t0` 物理身份，复挂 `dispatch-context.ts:269-281` 与锁释后两条历史来源入口（`sources[]` / `sourceRunId`）均优先消费 Run 产生时冻结的 `t0` 物理检出身份（绝不因可变 Junction 改指错归另一检出） |
| **Git 可执行发现闭环与 `.cmd` 一致性** | `packages/platform/src/workspace.ts:150`（`resolveGitExecutable() ?? 'git'`）与 `packages/drivers/src/worktrees.ts:225`（`return 'git'`）在发现拒收或缺失时回退裸 `'git'`；`workspace.ts:164-175` 直调 `execFile` 未兼容本地 `git.cmd` | 两路彻底移除裸 `'git'` 回退，严格遵守可执行发现拒收结论（零子进程拉起）；`workspace.ts#defaultExecGit` 对本地 `.cmd`/`.bat` 复用 `spawn-process.ts` 共享构造，原生 `git.exe` 保持直连 |
| **看板 `projectPath` 独立三层入口** | `board-mcp.ts:160-164`、`board-service.ts:217-225,261-266`、`board-queries.ts:146-195` 与 `board-cursor.ts:88-98,148-152` 绕过 `assertAbsoluteLocalPathOrFileUri`/`decodeLocalPathOrFileUri`，且 `decodeAndFoldBoardPath` 将外部参数解码与历史库行折叠混在同一函数 | MCP 与 Sidecar 看板入口统一调 `assertAbsoluteLocalPathOrFileUri`；Store `board-queries.ts`/`board-cursor.ts` 明确拆分「外部 `projectPath` 强校验（与 `overseer_query` 同口径，拒 UNC/ADS/相对路径且放行 `file://LOCALHOST/...`）」与「历史库内记录容错物理折叠（不因旧库脏串抛错）」 |
| **异步热路径零 `Atomics.wait` 可行性** | `engine-helpers.ts#RunArtifactWriter.writeReport` 签名已支持 `Promise<string \| null> \| string \| null` 且全仓 4 处调用点（`dispatch-context.ts:136,148,159,200`）均已 `await`；`worktree-git-exec.ts#writeAtomicArchiveFile` 仅被 `async worktrees.ts#freezeDelivery`（6 处）调用；`agy-acp.ts:696` `onFinalCleanup` 已被 `acp-lifecycle.ts:713-717` `await` 且类型允许 `Promise<void> \| void` | 全部 3 条 Sidecar/Driver 异步热路径均直接走异步 FS（`fs/promises` + `setTimeout` 退避或原生 `fs.promises.rm` `maxRetries/retryDelay`），**零 `Atomics.wait` 阻塞事件循环** |
| **Codex 托管 vs 独立单测 K-02 兼容** | `driver-source-context.ts:202-214` 依赖 `context.runsDir` 读历史来源归档；同时现有 K-02 独立驱动测试（`tests/integration/w4a-codex-gpt.test.ts:755`、`tests/unit/drivers/codex-gpt-outcome.test.ts:329-420`、`tests/unit/drivers/debt-audit-regressions.test.ts:104,583`）无 Sidecar 直接调 `createCodexGptDriver`/`buildCodexCompletedOutcome`（且同步调后者、以预建 `report.md` 目录触发写失败） | 新增 `DriverStartContextPort.managedReportArchive?: boolean`：托管运行由 `driver-start-context.ts` 置 `true`（同时保留 `runsDir`），Driver 零写盘、Sidecar 唯一归档一次并承接 K-02；独立驱动调用保持单次原子写（目标为目录快速失败，绝不以 `EPERM` 空转重试且必清 `.tmp`） |
| **大文件职责与容量余量观测** | `source-context.ts`（799L）、`codex-gpt-session.ts`（781L）、`writes-worker.ts`（772L）、`writes-case-step.ts`（772L）、`agy-acp.ts`（766L）、`case-engine.ts`（757L）、`worktrees.ts`（747L）；`tests/architecture/layers.test.ts:218-225,340-341` 当前仅对 `@ovsr/ui` 做包内环检测，尚未覆盖 `@ovsr/platform` | 严守 `AGENTS.md` 非阻塞容量原则（不设单文件行数硬上限或人为增行配额，按职责内聚将公共逻辑下沉至 `@ovsr/platform` 或既有辅助模块，其中 `source-context.ts` 删重委派后自然瘦身）；Wave 1 同步扩展 `tests/architecture/layers.test.ts` 对 `@ovsr/platform` 启用 AST 包内无环断言 |

---

## 2. 目标与非目标

### 2.1 目标

1. **路径身份唯一权威、写锁物理身份稳定与零环词法底座**：抽离零内部依赖的 `packages/platform/src/path-lexical.ts`（拟新增），并在 `tests/architecture/layers.test.ts` 增补 `@ovsr/platform` 包内无环自动断言；统一 `normalizeWinPath`、`foldPathKey`、`isWithinRootWin`、UNC/设备路径/NTFS ADS 本地路径守卫（覆盖普通查询、派发、Roots 及看板 `overseer_board_list` 三层独立入口），并在 `@ovsr/platform` 单源合并 `isSamePhysicalCheckout`；消除历史 8.3 短路径、NTFS Junction、`\\?\` 扩展路径在内核互斥、写锁、复挂、来源冻结、Codex 项目匹配、Hermes 主目录与图片去重上的身份分裂，严格保证 SQLite 写事务内零同步 `realpath` I/O，且通过零 DDL 的 `t0` 物理锁快照免疫 Junction 复挂前/运行中改指漂移。
2. **Windows 命令与环境边界加固**：扩展既有 `packages/platform/src/env.ts` 纯函数大小写无关读写；补齐 `executable.ts` `EPERM` 识别 WindowsApps App Execution Alias 与 `codex-exe.ts` UNC/ADS 拒收；彻底清除 `workspace.ts` 与 `worktrees.ts` 在 Git 可执行发现拒收后的裸 `'git'` 回退，并在 `spawn-process.ts` 统一 `.cmd`/`.bat` 的 `/v:off /d /s /c` + `windowsVerbatimArguments: true` + Fail-Closed 构造，由 `hermes-exe.ts` 与 `workspace.ts#defaultExecGit` 共享复用（保持原生 `.exe` 直连）；修复 `layout.ts` 透传 `options.env` 及 `scripts/takeover-helpers.ts` 清理 `TEMP`/`TMP`/`TMPDIR` 大小写变体。
3. **单一报告归档归属与按调用方分层的极薄 FS 原语**：彻底消除托管 Codex 成功路径对 `report.md` 的双写（保留 `runsDir` 历史来源读与 K-02 `failed/artifact_write_failed` 契约）；新增 `packages/platform/src/fs-atomic.ts`（拟新增）按同步/异步调用契约严格分层，清除 `.tmp` 泄漏与重复重试造轮，同时零破坏 `agy-session-cleanup.ts` 同步完成契约与 `signals.ts` 独立 `wx`+幂等语义。
4. **多轮信号等待调序**：解除 `case-engine-multi.ts` 拉起 `settled.reservedRunIds` 前的串行信号等待，同时不扩大 `/v1/admin/reload` `409 BUSY` 窗口。
5. **CI 中文空格 `TEMP`/`TMP` 门禁与真实路径回归**：仅在 `.github/workflows/ci.yml` Windows 测试步骤注入含中文+空格的 `TEMP`/`TMP`，补齐真实 NTFS Junction（含改指防漂移）与基于 OS 物理对象一致性核验的 8.3 短路径回归，原位同步 4 份活体 Spec 并全量跑通 `verify`、`test:all`、`release`。

### 2.2 严格冻结边界（绝对禁碰清单）

本分支严禁对以下文件作任何代码修改：

| 绝对禁碰文件 | 冻结依据 |
| :--- | :--- |
| `packages/store/src/schema.ts` | `docs/specs/kernel-store.md` 红线 #2 锁定 `user_version = 5`、4 张 `STRICT` 表与 10 索引零 DDL 漂移 |
| `packages/store/src/migrate-v43.ts` | 沙龙联合裁决与 `docs/inbox.md` 明确不碰存量冷备迁移（已有 Fail-Closed 中止保护且缺实盘故障证据） |
| `packages/sidecar/src/peer-inline.ts` | `docs/specs/case-protocol.md` 红线 #4 明文零改动边界 |
| `packages/drivers/src/acp-lifecycle.ts` | 2A 高敏生命周期契约（L713–717 已 `await onFinalCleanup`，本专项零需改动） |
| `packages/drivers/src/acp-stop-budget.ts` | 2A 高敏 8s 阶段 1 切片与 500ms `stdoutEofSeen` 收敛守卫 |
| `packages/drivers/src/codex-gpt-liveness.ts` | Codex 高敏单飞探活与断线补读状态机 |
| `packages/drivers/src/hermes-acp-gateway.ts` | Hermes 高敏零环三态 Gateway 证据叶模块 |
| `packages/platform/src/process-tree.ts` | `docs/specs/kernel-store.md` 红线 #4 锁定 8s 四阶段停稳与精确 6 键 `stopEvidence` |
| `packages/ui/src/index.ts` | `docs/specs/runtime-packaging.md` 锁定精确 29 项纯 `.ts` 公共导出面 |
| `packages/mcp/src/sidecar-launcher.ts`（特别是 L192） | `cwd: os.tmpdir()` 为 `docs/specs/kernel-store.md` 明文契约且受 `tests/unit/mcp/sidecar-launcher-env-cwd.test.ts` 保护 |

### 2.3 明确非目标与反过度防御显式裁剪

- **不拆第 8 包**：严格维持 7 包扁平单向 DAG 与零新外部依赖。
- **不引入 Branded Types / `EnvMap` 类体系 / 通用 `removePathWithWinRetry` FS 框架**：坚持纯函数、原始字符串与原生 Node `fs.promises.rm` / `fs.rmSync` 选项。
- **不在 SQLite `BEGIN IMMEDIATE` 写事务内做同步 `realpath` I/O，不用 `~` 猜测 8.3 短路径**。
- **不把 `Atomics.wait` 扩进 Sidecar / Driver 异步热路径**，不破坏 `packages/sidecar/src/agy-session-cleanup.ts` 同步完成契约（`tests/integration/debt-audit-sidecar-store.test.ts:304-306`），不重写 `packages/platform/src/signals.ts` 的 `wx`+幂等重试语义。
- **不把 `.cmd`/`.bat` 的 Fail-Closed 参数限制扩散到原生 `.exe` 或 POSIX 二进制**，不在 `quoteWinCmdArg` 里造 `%%`/`^%` 玄学双层转义器。
- **不把 `#pendingSignalPromises` 计入 `CaseEngine#getActivityCounts().inFlightTasks`**。
- **不改离线构建脚本的普通写盘**：`scripts/build.ts`、`scripts/release.ts`、`scripts/zip.ts` 保持现行离线写盘逻辑，仅切换用户插件目录的交换脚本（`scripts/fs-swap.ts`、`scripts/local-install-swap.ts`）与 `scripts/live.ts` 早退清理纳入收口。
- **不污染 `pnpm install` 缓存与 `.github/workflows/release.yml`**。
- **不做 `@ovsr/drivers` 包内横向去耦**：4 处 `codex-gpt-*` 对 `acp-lifecycle-helpers.ts` 反引与 `worktrees.ts → agy-acp-images.ts` 抽离留归 `docs/inbox.md` 模块职责拆解专项。
- **本评审阶段严禁修改生产代码、测试代码、`docs/inbox.md`、活体 Spec、创建配对 `-notes.md` 或执行 `git commit`**。

---

## 3. 核心架构与跨层契约表（原型预审）

### 3.1 `@ovsr/platform` 内部无环模块 DAG（Wave 1–3 落地后）

```mermaid
flowchart TB
  subgraph L0["Layer 0 · 零内部依赖叶模块"]
    pathLex["path-lexical.ts（拟新增）<br/>normalizeWinPath / foldPathKey / isWithinRootWin / UNC+ADS 守卫"]
    envMod["env.ts（扩展）<br/>buildSidecarEnv / buildWorkerEnv / read·set·deleteEnvCaseInsensitive"]
    fsAtom["fs-atomic.ts（拟新增）<br/>Sync 改名写 / Async 改名写（零 Atomics.wait / 零 sqlite）"]
    probeCfg["probe-config.ts"]
  end

  subgraph L1["Layer 1 · 基础服务"]
    layout["layout.ts<br/>realpathSafe / decodeLocalPathOrFileUri / createRuntimeLayout"]
    execMod["executable.ts<br/>isExecutableFile(+EPERM,UNC/ADS) / resolveExecutable"]
    spawnMod["spawn-process.ts<br/>buildWinCmdSpawnSpec(/v:off /d /s /c) / spawnManagedProcess"]
    guard["startup-guard.ts（零 node:sqlite）"]
  end

  subgraph L2["Layer 2 · 领域原语"]
    ws["workspace.ts<br/>foldFrozenCwdKey / isSamePhysicalCheckout / probeWorkspace"]
    kmutex["kernel-mutex.ts<br/>resolveKernelMutexPath"]
    codexExe["codex-exe.ts"]
    hermesExe["hermes-exe.ts"]
  end

  subgraph L3["Layer 3 · 复合只读模块"]
    lwt["linked-worktree.ts"]
    fcr["frozen-changes-required.ts"]
  end

  layout --> pathLex
  layout --> envMod
  execMod --> pathLex
  execMod --> envMod
  spawnMod --> envMod
  guard --> envMod
  ws --> pathLex
  ws --> layout
  ws --> execMod
  ws --> envMod
  ws --> spawnMod
  kmutex --> pathLex
  kmutex --> layout
  codexExe --> execMod
  codexExe --> envMod
  codexExe --> pathLex
  hermesExe --> envMod
  hermesExe --> execMod
  hermesExe --> probeCfg
  hermesExe --> spawnMod
  hermesExe --> pathLex
  hermesExe --> layout
  lwt --> layout
  lwt --> pathLex
  fcr --> layout
  fcr --> pathLex
```

### 3.2 非 UI 契约预审表（输入 / 预期行为 / 禁止行为 / 消费点）

| 域 | 权威实现符号 | 合法与异常输入边界 | 预期转移 / 输出行为 | 禁止行为（Fail-Closed 红线） | 关键跨层消费点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **本地路径守卫（UNC / 设备 / NTFS ADS，含看板对称入口）** | `packages/platform/src/path-lexical.ts`（拟新增）`#classifyUnsafeLocalPath` / `#assertSafeLocalPath` | **拒收**：`\\server\share`、`//server/share`、`\\?\UNC\...`、`\\.\...` 设备路径、`file:////server/share`、`file://host/...`、解码或 percent 还原后的 NTFS ADS（Windows/`[A-Za-z]:` 路径在首盘符 `:` 后再出现 `:`，或 `win32` 相对路径含 `:`，含 `file:///C:/repo%3Aads`、`\\?\C:\a\b:$DATA`）；**放行**：`C:\repo`、`\\?\C:\repo`、`file:///C:/repo`、`file://LOCALHOST/C:/repo`、POSIX `/tmp/repo`（非 win32 含 `:` 的纯 POSIX 路径放行） | `decodeLocalPathOrFileUri` 先解码 `file://` URI 再过守卫；`assertAbsoluteLocalPathOrFileUri` 额外拒相对路径与 Windows 驱动器相对路径 `C:foo`；看板 `overseer_board_list` 外部 `projectPath` 在 MCP/Sidecar/Store 三层与普通查询同口径强校验，同时与历史库内记录的容错物理折叠解耦；非法一律抛 `ContractError(INVALID_INPUT)` | 严禁放过 `overseer_board_list` 的 `file:///C:/repo%3Aads` 或 UNC 路径；严禁放过解码后 `file:////server/share`；严禁把合法扩展本地路径 `\\?\C:\repo` 误判为 UNC；严禁破坏 `file://LOCALHOST/C:/repo` 筛选或令历史库内脏路径抛错阻断列表 | `layout.ts`、`mcp/src/roots.ts`、`mcp/src/validation.ts`、`mcp/src/board-mcp.ts`、`sidecar/src/service-workspace.ts`、`sidecar/src/service-query.ts`、`sidecar/src/board-service.ts`、`store/src/queries-{views,workers,projects}.ts`、`store/src/board-queries.ts`、`store/src/board-cursor.ts`、`executable.ts`、`codex-exe.ts`、`hermes-exe.ts`、`agy-acp-images.ts` |
| **物理路径折叠与跨平台保护** | `packages/platform/src/workspace.ts#foldFrozenCwdKey` | 本机原生绝对路径（含已删除子目录位于 8.3 短路径或 Junction 之下）、未挂载盘符、跨平台合成路径（`platform !== process.platform` 或非本机语法如 win32 上 `/posix/repo`、linux 上 `C:\repo`） | 去 `fs.existsSync` 短路；仅当 `platform === process.platform` 且输入匹配本机绝对本地路径语法时调 `realpathSafe(rawPath, resolveReal)`（祖先回溯），再经 `foldPathKey(normalizeWinPath(...), platform)`；否则纯词法折叠；支持可选 `resolveReal` 注入 | 严禁因 `existsSync` 短路丢失已删子目录的祖先 8.3/Junction 解析；严禁对跨平台合成路径调本机 `path.resolve`/`realpath` 污染盘符或拼入 `process.cwd()`；严禁用 `~` 猜测短路径 | `workspace.ts#isSamePhysicalCheckout`、`store` 事务前预解析、`codex-gpt-protocol.ts#matchDesktopProject`、`project-id.ts`、`workspace-coords.ts`、`case-launch-context.ts`、`case-prompt-required.ts`、`source-freeze-helpers.ts`、`board-cursor.ts`（库内历史行折叠） |
| **Store 写锁零事务 I/O 与锁期冻结物理身份（零 DDL）** | `packages/store/src/workspace-lookup.ts#preResolveWorkspaceAliasesRead`（拟新增函数） + `workspace-locks.ts` | ① 历史行持 Junction `J`（指向 `WT1`）/ 8.3 / `\\?\` 锁，新写请求传 `WT1` 或 `J`；② 运行中 `J` 改指同仓 `WT2` 后，第二写请求直指 `WT1`；③ `J` 稳定指向 `WT1` 时并发写同仓 `WT2`；④ 已卸载盘符历史行 | 全部 9 个 `BEGIN IMMEDIATE` 写入口（含 `writes-inline-peer.ts:200-230`，严守 `peer-inline.ts` 冻结）在进入 `runImmediateTransaction` **之前**预解析候选 `workspaces`、目标工作区与同 `requestId` 控制帖生成 `pathAliases` 与目标 `t0` 物理快照；事务内加锁/预留同步将不可变 `t0` 物理快照（`lockedPhysicalCheckoutRoot`/`lockedPhysicalCheckoutKey`/`lockedPhysicalAnchor`）写入 `workspaces.lifecycle_json`（锁或 `owner_case_id` 有效期内严禁覆写，全释后方可清理/刷新）与 `runs.input_json.expectedLockedCheckout`（作为该 Run 不可变产生期物理检出归属）；重叠判定同时比对持锁行冻结 `t0` 快照与预解析别名：运行中改指 `J → WT2` 仍必拦对 `WT1` 的第二次写入，`J` 稳定指向 `WT1` 时同仓 `WT2` 不误拦 | **严禁在 `BEGIN IMMEDIATE` 写事务内做任何 `fs.realpathSync`/`fs.existsSync` I/O**；直调 `workspace-locks.ts`/`workspace-lookup.ts` 省略 `pathAliases` 时默认纯词法 + 读取既有冻结 `lockedPhysical*`；严禁在持锁或归属有效期内覆写 `lockedPhysical*`；已卸载盘符绝不抛未预期 I/O 异常 | `writes-start-run.ts`、`writes-worker.ts`、`writes-worker-lease.ts`、`writes-case-open.ts`、`writes-case-multi.ts`、`writes-case-reserve.ts`、`writes-case-step.ts`、`writes-advance.ts`、`writes-inline-peer.ts`、`writes-primitives.ts`、`writes-control.ts`、`writes-case-control.ts`、`queries-projects.ts` |
| **检出兼容性单一真相源、复挂与锁释后历史来源防漂移** | `packages/platform/src/workspace.ts#isSamePhysicalCheckout` + `packages/sidecar/src/case-launch-context.ts:148-160` + `packages/sidecar/src/dispatch-context.ts:269-281` + `packages/store/src/source-freeze-helpers.ts:126-129,488-496` + `packages/sidecar/src/case-prompt-required.ts:648-662` | ① 历史 Junction `J` 始终指向 `WT1`（`t0 = WT1, t1 = WT1`）；② `t0` 时 `J → WT1`，复挂前改指同仓 `WT2`（`t0 = WT1, t1 = WT2`，`commonDir` 相同）；③ 复用历史 direct 工作区 `J → WT1` 完成 Run R 且**释放锁后**将 `J` 改指 `WT2`，随后 `WT2` 与 `WT1` 分别通过 `sources[]` 与 `sourceRunId` 引用 R；④ 同仓不同 Worktree（`WT1` vs `WT2`）或 `git:` vs `dir:` 类型漂移 | 来源同检出统一委派 `@ovsr/platform#isSamePhysicalCheckout`；复挂路径中 `case-launch-context.ts` 优先消费 `t0` 冻结于 `runs.input_json.expectedLockedCheckout` / `ws.lifecycle.lockedPhysical*` 的规范物理根与前缀保真物理键，`dispatch-context.ts:269-281` 将 `t1` `attachExistingWorktree` 实探结果与冻结 `t0` 快照做**纯词法精确比对**（绝不在 `t1` 重新解析可变 Junction `J`）：`J` 恒指 `WT1` 时兼容放行，改指 `WT2` 立即报 `worktree_identity_drift`；**锁释后历史来源读取**：`source-freeze-helpers.ts`（`sources[]`）与 `case-prompt-required.ts`（`sourceRunId`）解析上游 Run 归属检出时，优先消费该 Run `runs.input_json.expectedLockedCheckout` 中冻结的交付产生期 `t0` 物理检出身份（仅对升级前缺快照的超旧历史 Run 回退共享 `ws.checkoutRoot`），确保 `J` 锁释后改指 `WT2` 时，`WT2` 必报 `source_checkout_mismatch` 而 `WT1` 及其等价别名继续放行 | **严禁在 `t1` 对可变 Junction `expectedLockedCheckout` 重新执行 `realpath` 导致锁端与复挂端同步漂移至 `WT2`**；严禁在锁释后由共享工作区行重解析改指后的 `J` 令 `WT2` 引用 `WT1` 产出或拒绝原 `WT1`；严禁以 `repoKey`/`commonDir` 放宽同检出校验；严禁在 Store 与 Driver 保留两套平行判定实现 | `store/src/source-freeze-helpers.ts`、`drivers/src/source-context.ts`、`sidecar/src/case-launch-context.ts`、`sidecar/src/case-prompt-required.ts`、`sidecar/src/dispatch-context.ts`、`drivers/src/worktrees.ts` |
| **内核互斥与 `layout.ts` `options.env`** | `packages/platform/src/kernel-mutex.ts#resolveKernelMutexPath`、`packages/platform/src/layout.ts#createRuntimeLayout` | `\\?\C:\data\` / `C:\DATA~1` / Junction 指向同一目录；`options.env` 含 `Temp`/`tmp`/`UserProfile`/`plugin_data` 大小写变体 | `resolveKernelMutexPath` 经 `foldPathKey(normalizeWinPath(realDir), process.platform)` 剥 `\\?\` 与尾斜杠；`createRuntimeLayout` 按 `options.homeDir > options.env(USERPROFILE/HOME) > os.homedir()` 与 `options.tempDir > options.env(TEMP/TMP/TMPDIR) > os.tmpdir()` 解析，且 `next` 隔离护栏在未显式覆写 `homeDir`/`tempDir` 时双检 `options.env` 与宿主真实目录 | 严禁不同路径形态算出不同命名管道破坏 Sidecar 单飞；严禁注入 `options.env` 绕过真实宿主 `next` 隔离防线；严禁改动 `sidecar-launcher.ts:192` `cwd: os.tmpdir()` | `sidecar/src/lock.ts`、`scripts/takeover-helpers.ts`、`mcp/src/entry.ts`、`sidecar/src/entry.ts` |
| **可执行发现、Git Fail-Closed 与 `.cmd`/`.bat` 封装** | `packages/platform/src/executable.ts#isExecutableFile`、`packages/platform/src/spawn-process.ts#buildWinCmdSpawnSpec`（拟新增函数）、`packages/platform/src/workspace.ts#defaultExecGit`、`packages/drivers/src/worktrees.ts#getGitExe` | ① `WindowsApps` `EPERM`/`EACCES` 非目录重解析点；② `PATH` 仅含 UNC `\\server\share\git.exe` 或 ADS `git.exe:ads`；③ 合法本地 `git.cmd`/`hermes.cmd` 含空格/中文/`()`/`&`/`!VAR!` vs 含 `[\x00\r\n%"]`；④ 原生 `git.exe` 等参数含 `%VAR%`/`"quoted"` | `isExecutableFile` 齐平识别 `EPERM` 与 `EACCES` 非目录重解析点并先拒 UNC/ADS；`workspace.ts#defaultExecGit` 与 `worktrees.ts#getGitExe` 彻底删除裸 `'git'` 回退——发现返回 `null` 即 Fail-Closed（前者不拉子进程直接返 `ENOENT` → `gitState: 'unknown'`，后者抛 `ContractError` 拒启，且显式 `override` 也过 UNC/ADS 守卫）；`.cmd`/`.bat` 统一走 `buildWinCmdSpawnSpec`（大小写无关 `ComSpec` + `['/v:off', '/d', '/s', '/c', cmdLine]` + `windowsVerbatimArguments: true`，对 `[\x00\r\n%"]` 抛 `ContractError(INVALID_INPUT)`），`hermes-exe.ts` 与 `workspace.ts#defaultExecGit` 共享复用；原生 `.exe` 保持直连零限制 | **严禁在 `resolveGitExecutable`/`resolveExe` 拒收或未找到时回退裸 `'git'` 重扫 `PATH` 拉起被拒候选**；严禁 `defaultExecGit` 对本地 `git.cmd` 绕开共享 `.cmd` 构造直调 `execFile`；严禁放行目录 Junction、悬空链接（`ENOENT`）、非重解析点受限文件或 POSIX `EPERM` 链接；严禁把 `.cmd` 字符限制扩散到原生 `.exe`/POSIX | `codex-exe.ts`、`hermes-exe.ts`、`workspace.ts`、`drivers/src/worktrees.ts`、`drivers/src/agy-acp.ts`、`drivers/src/codex-gpt-connection.ts`、`drivers/src/worktree-git-exec.ts` |
| **Codex 单一归档归属与分层 FS 原语** | `packages/platform/src/fs-atomic.ts`（拟新增） + `codex-gpt-outcome.ts` / `dispatch-context.ts` | 托管 Codex 成功完成（`direct` 与 `worktree` 写） vs 独立 Codex 驱动调用；写入 `.tmp` 途中失败或目标被目录预占（K-02）；临时目录清理遇 Windows 短暂锁 | 托管运行置 `managedReportArchive: true`（保留 `runsDir` 供来源读取）：Driver 零写盘，Sidecar 唯一异步原子写 `report.md` 一次，失败按 K-02 落 `failed/artifact_write_failed`（保 `originalStatus/Reason: 'completed'`）；独立调用走单次原子写（目标为目录快速失败、必清 `.tmp`）；`fs-atomic.ts`（拟新增）严格拆 Sync（`lock.ts`/`fs-swap.ts`/`local-install-swap.ts`）与 Async（`engine-helpers.ts`/`worktrees.ts` 6 写且 `files.json` 最后落盘） | **严禁在 Sidecar/Driver 异步热路径引入 `Atomics.wait`**；严禁删去传给 Codex 的 `runsDir` 破坏历史来源读取；严禁破坏 `agy-session-cleanup.ts` 同步完成契约与 `signals.ts` 独立 `wx`+幂等；严禁 `run-mcp.mjs` 出现 `node:sqlite` | `sidecar/src/lock.ts`、`sidecar/src/engine-helpers.ts`、`sidecar/src/driver-start-context.ts`、`sidecar/src/dispatch-context.ts`、`drivers/src/codex-gpt-{session,outcome}.ts`、`drivers/src/worktree-git-exec.ts`、`drivers/src/worktrees.ts`、`drivers/src/agy-acp.ts`、`scripts/{fs-swap,local-install-swap,live}.ts` |
| **多轮信号等待调序** | `packages/sidecar/src/case-engine-multi.ts:489-494` | `settled.reservedRunIds.length > 0` 且 `SignalsPort.writeDone` 挂起或慢写盘；`settled.reservedRunIds.length === 0`；`/v1/admin/reload` 并发检查 | 先发起并跟踪 `const signalPromise = emitMultiSettlementSignals(...)` → 立即遍历 `settled.reservedRunIds` 调 `launchStoredRun(nextRunId)` → 原任务再 `await signalPromise` | 严禁将 `#pendingSignalPromises` 计入 `CaseEngine#getActivityCounts().inFlightTasks`；严禁丢弃 `signalPromise` 导致未捕获拒绝或绕过 `flushSignals()` | `sidecar/src/case-engine-multi.ts`、`sidecar/src/case-engine.ts`、`sidecar/src/http-server.ts` |

---

## 4. 分波清单（5 个可独立验证、可独立提交的小批次）

> **顺序依赖与回退边界**：主干依赖链为 **Wave 1 → Wave 2 → Wave 3 → Wave 5**（Wave 2 消费 Wave 1 的 `path-lexical.ts`（拟新增） 本地路径守卫，Wave 3 在其上收口报告归档与分层 FS，Wave 5 汇总前 4 波后开启中文空格 `TEMP`/`TMP` CI 门禁与活体 Spec 同步）；**Wave 4**（`case-engine-multi.ts` 多轮信号等待调序）功能完全解耦，可独立验证与独立回退。每波单独闭环测试并独立提交；主干链若需回退按逆依赖序整波回退，不跨波割裂提交。

### Wave 1 · 路径身份唯一权威、无环词法叶模块与跨层检出兼容性收口

- [ ] **1.1 抽离零内部依赖词法叶模块 `packages/platform/src/path-lexical.ts`（拟新增）并补齐 `@ovsr/platform` 包内无环自动守卫**
  - 下沉 `normalizeWinPath`、`foldPathKey`、`isWithinRootWin` 至 `packages/platform/src/path-lexical.ts`（拟新增），零导入同包其他文件，彻底消除 `workspace.ts` ↔ `layout.ts` / `kernel-mutex.ts` 潜在环；`packages/platform/src/workspace.ts` 与 `packages/platform/src/index.ts` 原样重导出保持兼容。
  - 新增纯词法本地路径守卫（`isUncOrNetworkPath`、`hasNtfsAdsSyntax`、`assertSafeLocalPath` 等，精确区分合法扩展本地路径 `\\?\C:\...` 与非法 `\\server\share`、`//server/share`、`\\?\UNC\...`、`\\.\...` 设备路径及 NTFS ADS）。
  - 将 `packages/platform/src/linked-worktree.ts` 与 `packages/platform/src/frozen-changes-required.ts` 对词法函数的导入指向 `./path-lexical.ts`（拟新增）。
  - 扩展 `tests/architecture/layers.test.ts`（复用既有 `buildRelativeImportGraph` 与 `detectImportCycles`，零新守卫框架），与 `@ovsr/ui` 并列增补 `@ovsr/platform` 内部模块有向无环自动校验，为平台包无环提供持续 CI 实证。
- [ ] **1.2 修复 `layout.ts`、`workspace.ts#foldFrozenCwdKey`、`kernel-mutex.ts` 与看板 `projectPath` 三层对称入口**
  - `packages/platform/src/layout.ts`：`normalizeForComparison`（L138–141）复用 `foldPathKey(path.resolve(filePath))` 剥 `\\?\` 与尾斜杠；`decodeLocalPathOrFileUri`（L55–87）在解码后（含 `file:////server/share`、`file:///C:/repo%3Aads` 与普通路径）强制执行共享 UNC + 设备路径 + NTFS ADS 拒收；`assertAbsoluteLocalPathOrFileUri`（L90–106）复用解码守卫并额外拒绝驱动器相对路径 `C:foo` 与 UNC 伪绝对路径。核验既有联动消费点：`packages/mcp/src/roots.ts`、`packages/mcp/src/validation.ts`、`packages/sidecar/src/service-workspace.ts`、`packages/sidecar/src/service-query.ts`、`packages/store/src/queries-views.ts`、`packages/store/src/queries-workers.ts`、`packages/store/src/queries-projects.ts`。
  - **补齐看板 `overseer_board_list` 独立 `projectPath` 三层入口守卫**：
    - `packages/mcp/src/board-mcp.ts:160-164`（`validateBoardListInput`）：接入 `assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath')`（经 `wrapProtocolValidation`，与 `validation.ts:593` 对称）；
    - `packages/sidecar/src/board-service.ts:217-225,261-266`（`handleBoardList`）：接入 `assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath')`（与 `service-query.ts:67` 对称）；
    - `packages/store/src/board-queries.ts:146-195`（`listBoardRead`）与 `packages/store/src/board-cursor.ts:88-98,148-152`（`resolveBoardWorkspaceMatchPaths`）：明确拆分外部 `projectPath` 参数校验（经 `assertAbsoluteLocalPathOrFileUri` / `decodeLocalPathOrFileUri` 拒收 UNC、`file:////server/share`、ADS `file:///C:/repo%3Aads` 与相对路径，同时正常放行合法 `file://LOCALHOST/C:/repo`）与历史库内记录身份折叠（`collectCaseCandidatePaths`/`rowMatchesWorkspacePaths` 与 `workspaces` 展开行改走独立容错 `foldStoredBoardPath` / `foldFrozenCwdKey`，绝不因旧库遗留串抛错中断看板）。
  - `packages/platform/src/workspace.ts#foldFrozenCwdKey`（L229–236）：移除 `fs.existsSync(rawPath)` 短路，支持可选 `resolveReal` 注入，且仅当 `platform === process.platform` 与输入符合本机绝对本地路径语法时调 `realpathSafe`，守住跨平台合成路径与未挂载盘符不误调本机 `realpath`。
  - `packages/platform/src/kernel-mutex.ts#resolveKernelMutexPath`（L21–36）：改用 `foldPathKey(normalizeWinPath(realDir), process.platform)`，剥 `\\?\` 与尾斜杠，确保常规/扩展/短路径/Junction 哈希出同一命名管道。
- [ ] **1.3 收口跨层物理检出身份、零事务内 `realpath` I/O、锁期冻结 `t0` 物理快照与单一检出兼容性实现**
  - 在 `packages/platform/src/workspace.ts` 新增并导出单源 `isSamePhysicalCheckout` 与前缀保真物理检出键助手（如 `foldPhysicalCheckoutKey`，仅用于事务外/读路径），合并消除 `packages/store/src/source-freeze-helpers.ts:68-92` 与 `packages/drivers/src/source-context.ts:404-424` 重复判定（`source-context.ts` 保留 `!targetCheckoutRoot && !targetCheckoutKey` 早返后委派）。
  - 在 `packages/store/src/workspace-lookup.ts` 新增事务外只读预解析助手（`preResolveWorkspaceAliasesRead`），在全部 9 处 `BEGIN IMMEDIATE` 写入口（`writes-start-run.ts`、`writes-worker.ts` ×2、`writes-case-open.ts`、`writes-case-multi.ts`、`writes-case-reserve.ts`、`writes-case-step.ts`、`writes-advance.ts`、`writes-inline-peer.ts:200-230`，严格保持 `peer-inline.ts` 冻结）进入 `runImmediateTransaction` **之前**预解析候选 `workspaces` 行、目标工作区物理身份快照（`t0`）与同 `requestId` 幂等 `storedPayload['frozenCwd']`（同步将 `writes-start-run.ts:145`、`writes-case-multi.ts:137`、`writes-case-open.ts:197`、`writes-worker-lease.ts:405` 的 `foldFrozenCwdKey` 移出写事务）：
    - **零 DDL 冻结 `t0` 物理锁与交付归属身份**：`acquireWorkspaceWriteLock` 与全部 Run 预留写路径（含 direct、worktree、只读 `reuse` 及 `writes-inline-peer.ts` 预留只读子 Run）在 `BEGIN IMMEDIATE` 内将 `t0` 解析出的不可变物理根/键/锚点持久化至 `workspaces.lifecycle_json`（`lockedPhysicalCheckoutRoot`/`lockedPhysicalCheckoutKey`/`lockedPhysicalAnchor`，在 `writer_run_id IS NOT NULL` 或 `owner_case_id IS NOT NULL` 有效期内严禁覆写，仅当写锁与归属全部释放或在空闲工作区重新加锁时清理/刷新）与 `runs.input_json.expectedLockedCheckout`；
    - **事务内零 `fs.*` 写锁判定**：`workspace-locks.ts`（`assertWriteLockAvailable`/`acquireWorkspaceWriteLock`）与 `workspace-lookup.ts`（`findExistingWorkspaceRow`）事务内仅查持锁行冻结 `t0` 物理快照 + `pathAliases` + 词法回退，物理零 `realpath` I/O、零 `~` 猜测；即使运行中将 Junction `J` 从 `WT1` 改指 `WT2`，原持锁行冻结的 `t0` 物理快照仍为 `WT1`，对 `WT1` 的第二次并发写必然报 `BUSY/workspace_busy`；读路径 `mergeProjectGroupsByRoot`（`queries-projects.ts:78`）对齐 `foldFrozenCwdKey`。
  - 修复复挂与锁释后历史来源防漂移链（`packages/sidecar/src/case-launch-context.ts:148-160` + `packages/sidecar/src/dispatch-context.ts:269-281` + `packages/store/src/source-freeze-helpers.ts:126-129,488-496` + `packages/sidecar/src/case-prompt-required.ts:648-662`）：
    - 复挂路径：`case-launch-context.ts` 构造 `expectedLockedCheckout` 时优先消费 `t0` 冻结于 `runs.input_json.expectedLockedCheckout` / `ws.lifecycle.lockedPhysical*` 的规范物理根与前缀保真物理键（不再将可变 Junction `J` 延迟到复挂时重解析）；`dispatch-context.ts:269-281` 将 `t1` `attachExistingWorktree` 返回的实际物理检出与冻结 `t0` 快照执行**纯词法精确比对**（仅极早期缺失 `t0` 快照的历史在途行保留只读兜底）：`J` 恒指 `WT1` 时无缝兼容，复挂前将 `J` 改指同仓 `WT2`（即使 `commonDir` 校验通过）必报 `worktree_identity_drift`，真实漂移、同仓不同 Worktree 与 `git:`/`dir:` 类型漂移均严格拦截；
    - 锁释后历史来源路径：`source-freeze-helpers.ts`（`sources[]` 的 `resolveOriginCheckoutForRun` / direct 来源冻结）与 `case-prompt-required.ts`（`sourceRunId` 的 `resolveSourceRunFromStore`）均优先消费该上游 Run `runs.input_json.expectedLockedCheckout` 中冻结的交付产生期 `t0` 物理检出身份（仅对升级前缺快照的超旧历史 Run 回退共享 `ws.checkoutRoot`）；因此即使历史 direct 工作区 `J → WT1` 完成 Run R 并释放锁后将 `J` 改指 `WT2`，两条来源入口对 `WT2` 均必报 `source_checkout_mismatch`，而原检出 `WT1` 及其等价别名继续放行。
  - 修复 `packages/drivers/src/codex-gpt-protocol.ts#matchDesktopProject`（L436–475）与 `hasExplicitCrossDriveRootEvidence`（L391–403）改用 `foldFrozenCwdKey` 并安全处理盘根 `/` 边界。
  - 修复 `packages/platform/src/hermes-exe.ts#normalizeExplicitHermesHome`（L535–577）接入共享 UNC/设备路径/ADS 守卫与 `realpathSafe`；`resolveHermesMemoryKey`（L475–526）保持**零磁盘纯词法**并在 `project` 域对 `checkoutKey`/`cwd` 执行词法 `foldPathKey` 规范化（不改已有 `git:w:/repo` 哈希结果）。
  - 统一 `packages/sidecar/src/worker-context.ts:144` 与 `packages/sidecar/src/session-reuse-worker.ts:276` 的 `deliveredImagePaths` 规范去重键（区分相对工作区路径与绝对物理路径）；加固 `packages/drivers/src/agy-acp-images.ts`（L116–203）：相对路径锚定 `realpathSafe(workspaceDir)`，在 `rawPath`、工作区解析路径与 `realpathSafe` 后均执行 UNC/设备路径/ADS 守卫（保留合法外部绝对路径、本地符号链接与硬链接），违规抛 `AcpSessionError('invalid_image', ...)`。
  - 统一收口 5 处 `git:${foldPathKey}`（均位于事务外或读路径）：`packages/sidecar/src/project-id.ts`（`resolveProjectIdForRepo`/`collectRepoProjectIdAliases`/`resolveReuseWorkspaceSourceRoot` 改物理根比对）、`packages/sidecar/src/workspace-coords.ts`（L102–119、L321–334 改物理根/仓比对，且 L148–165 对已存在复挂子目录补 `realpathSafe` 防工作树内符号链接逃逸）、`packages/sidecar/src/case-launch-context.ts:123`、`packages/sidecar/src/case-prompt-required.ts:665`、`packages/store/src/source-freeze-helpers.ts:121,147`。
- [ ] **1.4 Wave 1 独立验证与提交点**
  - 新增/补充跨层单元与集成回归：
    - `@ovsr/platform` 包内无环自动守卫（`tests/architecture/layers.test.ts`）；
    - 可注入 `resolveReal` 的 8.3/Junction 写锁与零事务内 `realpath` 断言；
    - 补齐 `tests/integration/gate2-r3-regressions.test.ts:326-352` 与锁释后历史来源盲区：真实/可切换目标 Junction 复挂与来源隔离回归（`J` 恒指 `WT1` 放行；`t0` 取锁后复挂前 `J` 改指同仓 `WT2` 且 `commonDir` 一致时经真实 `attachExistingWorktree` 必报 `worktree_identity_drift`；运行中 `J` 改指 `WT2` 后对 `WT1` 第二次写入仍报 `BUSY/workspace_busy`；**锁释后来源隔离**：历史 direct 工作区 `J → WT1` 完成 Run R 且释放锁后将 `J` 改指 `WT2`，验证 `sources[]` 与 `sourceRunId` 两条入口对 `WT2` 均拒收 `source_checkout_mismatch`，而原 `WT1` 及其等价别名继续放行；同时覆盖 `writes-inline-peer.ts` 非盲只读 `reuse` 子 Run 冻结快照）；
    - 看板 `overseer_board_list` 三层对称入口（MCP/Sidecar/Store）：拒收 `file:///C:/repo%3Aads`、`\\server\share`、`file:////server/share` 与相对路径，放行 `file://LOCALHOST/C:/repo`，且历史库行容错折叠不抛错；
    - `agy-acp-images` UNC/ADS 拒收与 `worker-context.ts`/`session-reuse-worker.ts` 图片去重回归。
  - 跑通 `pnpm run typecheck`、`pnpm test`、`pnpm run test:portable` 及受影响的 Store/Drivers/Sidecar/MCP 集成测试后独立提交。

---

### Wave 2 · Windows 可执行发现、Git Fail-Closed、共享 `.cmd` 封装与大小写无关 Env / `layout.ts` `options.env`

- [ ] **2.1 扩展既有 `packages/platform/src/env.ts`（纯函数大小写无关读写，零类封装）**
  - 在 `packages/platform/src/env.ts` 原位新增并自 `packages/platform/src/index.ts` 导出：`readEnvCaseInsensitive`、`setEnvCaseInsensitive`、`deleteEnvCaseInsensitive`。
  - 消除重复局部实现并切换消费：`packages/platform/src/executable.ts`、`packages/platform/src/codex-exe.ts`、`packages/platform/src/hermes-exe.ts`、`packages/platform/src/spawn-process.ts`、`scripts/live.ts`。
  - 修复 `packages/platform/src/layout.ts#createRuntimeLayout`（L220–244）：`OVSR_PLUGIN_DATA`/`PLUGIN_DATA` 改大小写无关读取；`homeDir`/`tempDir` 优先消费注入 `options.env`（`USERPROFILE`/`HOME`、`TEMP`/`TMP`/`TMPDIR`）再回退 `os.homedir()`/`os.tmpdir()`；`profile === 'next'` 且未显式覆盖 `options.homeDir`/`options.tempDir` 时双检 `options.env` 与真实宿主 `os.homedir()`/`os.tmpdir()`，杜绝凭 `options.env` 绕过现役隔离防线。
  - 修复 `scripts/takeover-helpers.ts#prepareIsolatedChildEnv`（L297–299）改用 `setEnvCaseInsensitive` 清理 `TEMP`/`TMP`/`TMPDIR` 大小写变体，且 `resolveValidatedExplicitChildTemp`（L241）改用 `readEnvCaseInsensitive`。
- [ ] **2.2 加固 `executable.ts`、`codex-exe.ts` 与彻底封堵 Git 裸名回退**
  - `packages/platform/src/executable.ts#isExecutableFile`（L124–161）：先拒 UNC/设备路径/NTFS ADS（返回 `false`）；L147 补齐 `EPERM` 与 `EACCES` 齐平识别 `win32` `WindowsApps` App Execution Alias 非目录重解析点，严格保持目录 Junction、悬空链接（`ENOENT`）、非重解析点受限文件、非白名单扩展名与 POSIX 无执行权全部拒收。
  - `packages/platform/src/codex-exe.ts`：显式 `CODEX_CLI_PATH`（L247–258）与 Windows MSIX 注册表 `pkgRoot`（L325–329）先过共享 UNC/设备路径/NTFS ADS 拒收（Fail-Closed 返回 `null` 或跳过不安全 `pkgRoot`）。
  - **封堵 Git 两路裸 `'git'` 回退（遵守可执行发现拒收结论）**：
    - `packages/platform/src/workspace.ts#defaultExecGit`（L143–198）：移除 L150 `?? 'git'` 回退；当 `resolveGitExecutable` 返回 `null`（缺失或 `PATH` 仅含被 UNC/ADS 拒收候选）时，零子进程拉起，直接返回 `{ ok: false, stdout: '', stderr: '未找到可用的本地 git 可执行文件。', exitCode: null, errorCode: 'ENOENT' }`（令 `probeWorkspace` 诚实落 `gitState: 'unknown'`）；同时对 `GIT_OPTIONAL_LOCKS`/`GIT_TERMINAL_PROMPT` 改用 `setEnvCaseInsensitive`。
    - `packages/drivers/src/worktrees.ts#getGitExe`（L199–226）：移除 L225 `return 'git'` 回退；显式 `override` 先校验不含 UNC/设备路径/NTFS ADS（违规抛 `ContractError(INVALID_INPUT)`）；`resolveExe('git', ...)` 返回 `null` 时立即 Fail-Closed 抛 `ContractError(ERROR_CODES.UNSUPPORTED, ..., { reason: 'git_not_found' })`，严禁交由子进程重扫 `PATH` 拉起被拒候选。
- [ ] **2.3 统一 `spawn-process.ts` `.cmd`/`.bat` 构造并由 `hermes-exe.ts` 与 `workspace.ts#defaultExecGit` 共享复用**
  - 在 `packages/platform/src/spawn-process.ts` 抽离并导出 `buildWinCmdSpawnSpec(command, args, env)`：仅针对 `platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)` 生效，采用大小写无关 `ComSpec`、参数 `['/v:off', '/d', '/s', '/c', cmdLine]` 与 `windowsVerbatimArguments: true`；对 `command` 或 `args` 中 `cmd.exe` 不可无损表达的 `[\x00\r\n%"]` Fail-Closed 抛 `ContractError(INVALID_INPUT)`，同时确保含空格/中文/`()`/`&`/`^`/`!` 路径与参数安全透传；**严禁将任何限制扩散到原生 `.exe` 或 POSIX 二进制**。
  - 将 `packages/platform/src/hermes-exe.ts#defaultExecHermesProbe`（L224–240）切换复用 `buildWinCmdSpawnSpec`（补齐 `windowsVerbatimArguments: true`、安全引号与大小写无关 `ComSpec`），并修复 `buildDefaultCommonHermesPaths`（L100–114）`win32` 分支改用 `path.win32.join`。
  - 将 `packages/platform/src/workspace.ts#defaultExecGit`（L164–175）对本地 `git.cmd`/`.bat` 切换复用 `buildWinCmdSpawnSpec`（含 `windowsVerbatimArguments: true`），与 `worktree-git-exec.ts#execGitManaged` 保持一致；原生 `git.exe` 与 POSIX `git` 保持直连 `execFile`。
- [ ] **2.4 Wave 2 独立验证与提交点**
  - 扩充 `tests/unit/platform/executable-alias.test.ts`、`tests/unit/platform/platform.test.ts` 与端到端进程回归：
    - `EPERM` WindowsApps 重解析点正反例 + `codex-exe.ts` UNC/ADS 拒收；
    - 实测 `probeWorkspace` 与 `createWorktreeManager` 在 `PATH` 仅含 UNC `git.exe` 时严格 Fail-Closed 且零子进程拉起（不止测 `isExecutableFile` 返回值）；
    - 实测 Windows 合法本地 `git.cmd` 在 `probeWorkspace` 与 `createWorktreeManager` 两路均经共享 `.cmd` 构造正常执行，原生 `git.exe` 保持直连且放行 `%VAR%`；
    - 实测 `.cmd` 空格+中文+`()`+`&`+`!VAR!` 不展开、`%VAR%`/`"` Fail-Closed 拒收，及 `layout.ts` / `takeover-helpers.ts` 大小写变体 Env。
  - 跑通 `pnpm run typecheck`、`pnpm test` 及 `w4a-hermes-acp` / `w4a-codex-gpt` / `w2a-worktrees` / `gate6-release-and-takeover` 回归后独立提交。

---

### Wave 3 · 消除 Codex `report.md` 正常路径双写 + 分层极薄 FS 原语 + `scripts/fs-swap.ts` 复用

- [ ] **3.1 彻底消除托管 Codex 成功路径对 `report.md` 的双写**
  - `packages/protocol/src/ports.ts#DriverStartContextPort` 新增可选只读字段 `managedReportArchive?: boolean`（纯类型零运行期代码）。
  - `packages/sidecar/src/driver-start-context.ts#buildDriverStartContext` 固定透传 `managedReportArchive: true`，同时**完整保留 `runsDir`** 供 `packages/drivers/src/driver-source-context.ts:202-214` 读取历史来源归档。
  - `packages/drivers/src/codex-gpt-session.ts:740-758` 将 `skipReportWrite: context.managedReportArchive === true` 传给 `settleCodexTurnAfterLoop` → `packages/drivers/src/codex-gpt-outcome.ts#buildCodexCompletedOutcome`：
    - **托管路径（`skipReportWrite: true`）**：Driver 零写盘，仅产出 `reportText`/`summary`/`preview`/`result: { bytes, preview, evidence }`；由 Sidecar `case-engine.ts:625-640` → `dispatch-context.ts:134-200` 唯一归档 `report.md` 一次（`direct`/只读走 `writeFrozenReportArtifact`，`worktree` 写走 `freezeDelivery`），落盘失败经 `settlement-diagnostics.ts:183-186` 完整保持 K-02 `failed/artifact_write_failed` + `originalStatus/Reason: 'completed'`（未停稳仍优先降 `unknown`）。
    - **独立驱动调用（`skipReportWrite` 省略/`false`）**：保留原有 K-02 独立行为，并将 L103 裸 `fs.writeFileSync` 升级为 `writeFileAtomicSync`（目标为目录快速失败、必清 `.tmp`，消除半写风险）。
- [ ] **3.2 新增按调用方完成契约分层的极薄 `packages/platform/src/fs-atomic.ts`（拟新增）**
  - 仅依赖 `node:crypto`、`node:fs`、`node:fs/promises`、`node:path`（零内部依赖、零 `node:sqlite`），自 `packages/platform/src/index.ts` 导出两层极薄原语：
    - **同步层（仅限启动/目录交换/独立同步场景，严禁扩入 Sidecar 异步热路径）**：`renameSyncWithWinRetry`（`win32` 针对 `EBUSY`/`EPERM`/`EACCES` 有限线性退避，可选 `rejectTargetDirectory` 快速失败不空转）与 `writeFileAtomicSync`（`writeFileSync` 与 `renameSyncWithWinRetry` 同在 `try` 内，失败必清 `.tmp` 且不遮蔽主错误）。
    - **异步层（零 `Atomics.wait`，纯 `fs/promises` + `setTimeout` 有限退避）**：`renameWithWinRetry` 与 `writeFileAtomicAsync`（失败必清 `.tmp` 且目标为目录快速失败）。
- [ ] **3.3 按分层契约切换全部生产与脚本消费点（严守不变契约）**
  - **同步消费点**：
    - `packages/sidecar/src/lock.ts#writeJsonAtomic`（L56–90）：委托 `writeFileAtomicSync`，删除局部 `SYNC_WAIT_BUF`/`sleepSync`，同步修复 L67 写 `.tmp` 漏在 `try` 清理块外的缺陷。
    - `scripts/fs-swap.ts`：`renameSyncWithWinRetry` 改为薄委托 `@ovsr/platform` 原语（删局部 `SLEEP_SAB`/`sleepSyncMs`），完整保留自身 `replaceDirectoryAtomically`/`replaceDirectoryPairAtomically` 两阶段回滚、备份路径披露与 `runWithStagedDirCleanup`。
    - `scripts/local-install-swap.ts`：默认文件/目录改名与回滚路径（L100、L199、L280、L333、L341）复用 `renameSyncWithWinRetry`（透传自定义 `hooks.renameSyncImpl`/`fileRenameSyncImpl` 不破坏降级测试钩子；首次目录改名遇真实进程长锁仍保留既有 `windows_file_fallback` 降级分支）。
  - **异步消费点（零 `Atomics.wait`）**：
    - `packages/sidecar/src/engine-helpers.ts#createFsArtifactWriter`（L114–152）：改为 `async writeReport` 委派 `writeFileAtomicAsync`（已核实全仓仅经 `await writeFrozenReportArtifact` 调用），补齐 `.tmp` 失败必清与异步 Windows 锁重试。
    - `packages/drivers/src/worktree-git-exec.ts#writeAtomicArchiveFile`（L63–68）与 `packages/drivers/src/worktrees.ts#freezeDelivery`（L565–720）：切换为异步原子写（`await writeFileAtomicAsync`），覆盖 `freezeDelivery` 全部 6 处落盘并严格保持 `files.json` 最后落盘作为提交标记，失败必清 `.tmp`。
    - `packages/drivers/src/agy-acp.ts:696-707`（`onFinalCleanup`，已被 `acp-lifecycle.ts:713-717` `await`）：改为 `async` 调原生 `await fs.promises.rm(tempDirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })`。
  - **早退清理与明确保持不变**：
    - `scripts/live.ts`（L513–537 早退分支）：补齐 `{ recursive: true, force: true, maxRetries: 5, retryDelay: 50 }` 与 `try/catch`（与 L618 `finally` 一致且不掩盖主错误）。
    - **保持不变**：`packages/sidecar/src/agy-session-cleanup.ts` 严格保持同步完成契约（满足 `tests/integration/debt-audit-sidecar-store.test.ts:304-306` `closeCase()` 返回即已删，不引入 `Atomics.wait`，仅可按原生 `fs.rmSync` 有限参数安全收口）；`packages/platform/src/signals.ts` 保持独立 `wx` + 幂等语义；确认 `packages/platform/src/startup-guard.ts` 与打包产物 `runtime/run-mcp.mjs` 仍零 `node:sqlite` 字符串。
- [ ] **3.4 Wave 3 独立验证与提交点**
  - 新增托管 Codex `CaseEngine` 实测回归：断言 `report.md` 全程仅写入 1 次、跨 Run `sourceRunId` 历史读取仍正常、Sidecar 写失败落 `failed/artifact_write_failed` 且保留 `originalStatus/Reason: 'completed'`；新增 `lock.ts` 写 `.tmp` 中途抛错必清残余回归、`fs-atomic.ts`（拟新增）同步/异步重试与目标目录快速失败回归、`fs-swap.ts` 回滚回归。
  - 跑通 `pnpm run typecheck`、`pnpm test`、`pnpm run build`（验证 `run-mcp.mjs` 零 `node:sqlite` 门禁）及 `w4a-codex-gpt` / `w2a-worktrees` / `debt-audit-sidecar-store` / `gate6-release-and-takeover` 回归后独立提交。

---

### Wave 4 · `packages/sidecar/src/case-engine-multi.ts` 多轮信号等待调序

- [ ] **4.1 调整多轮结算信号与后继拉起顺序**
  - 修改 `packages/sidecar/src/case-engine-multi.ts:489-494`：
    1. 先调用 `const signalPromise = emitMultiSettlementSignals(signals, settled, req.segment, trackSignal, onDiagnostic);`（同步发起信号写盘并通过 `trackSignal` 登记至 `#pendingSignalPromises`）；
    2. 立即遍历 `settled.reservedRunIds` 执行 `launchStoredRun(nextRunId)`，将后继 Run 同步注册入 `runTasks` 并立刻启动；
    3. 原任务末尾 `await signalPromise`，保证无未捕获拒绝且正常排空。
  - 核查 `packages/sidecar/src/case-engine.ts:725-738` 与 `packages/sidecar/src/http-server.ts:218-231`：**严禁将 `#pendingSignalPromises` 计入 `inFlightTasks`**，保持 `/v1/admin/reload` `409 BUSY` 判定窗口不变。
- [ ] **4.2 补齐可控挂起 `SignalsPort` 回归测试并独立提交**
  - 新增可控挂起 `SignalsPort` 集成/单元测试：
    - 正向场景：多轮结算预留后继 Run 且旧 Run `.done` 写入 Promise 人为挂起时，断言后继 Run 立即进入驱动 `start()`（无需等待旧 `.done` 返回）；释放挂起信号后，原任务与全部信号正常收敛且 `runTasks` 归零；
    - 边界场景：`settled.reservedRunIds` 为空时原任务仍等待信号完成；`emitSegmentSignalAsync` 慢写盘期间 `getActivityCounts().inFlightTasks` 不因 `#pendingSignalPromises` 误升导致 `reload` 误报 `409 BUSY`。
  - 跑通 `pnpm run typecheck`、`pnpm test` 及 `gate3-collaboration-kernel` / `case-engine` 相关套件后独立提交。

---

### Wave 5 · Windows CI 中文空格 `TEMP`/`TMP` 门禁、真实 Junction / 8.3 回归、活体 Spec 同步与全量发版校验

- [ ] **5.1 `.github/workflows/ci.yml` 仅 Windows 测试步骤注入中文空格 `TEMP`/`TMP`**
  - 严格限定修改 `.github/workflows/ci.yml` 的 Windows `Run full offline test suite` 单步（当前 L59–61）：先在 `$env:RUNNER_TEMP` 下创建含中文与空格的目录（如 `ovsr 临时 目录`），仅在该步骤内覆写 `$env:TEMP` 与 `$env:TMP` 后运行 `pnpm run test:all`。
  - 核查不污染 `Install dependencies (frozen lockfile)` 缓存步骤、不污染 `Build static bundle` / `Assemble and verify release archive`、**严禁触碰 `.github/workflows/release.yml`**。
- [ ] **5.2 补齐真实 NTFS Junction（含改指防漂移）与基于物理对象核验的 Windows 8.3 回归**
  - 新增 Windows 真文件系统回归（如 `tests/integration/win-fs-path-hardening.test.ts`（拟新增）或归入既有平台/存储集成套件）：
    - **真实 Junction 回归（`win32` 无管理员权限直跑）**：`fs.symlinkSync(realDir, junctionDir, 'junction')`，全链路断言 `foldFrozenCwdKey`（含未创建子目录）、`resolveKernelMutexPath`（含 `\\?\` 扩展路径）、历史 Junction 持锁拦双写 + 异 Worktree 不误拦、`J` 恒指 `WT1` 复挂放行、`t0` 取锁后复挂前真实改指 `J → WT2`（同仓 `commonDir` 一致）触发 `worktree_identity_drift`、运行中改指 `J → WT2` 后对 `WT1` 二次并发写仍报 `BUSY/workspace_busy`、`isSamePhysicalCheckout`、`matchDesktopProject`、`deliveredImagePaths` 去重。
    - **诚实 Windows 8.3 短路径回归（禁长路径自比伪装，且不依赖 `~` 字符特征）**：通过操作系统接口（`cmd.exe /d /c for %I in ("<longPath>") do @echo %~sI`）获取 OS 返回的短路径，核验以下两项均成立后执行真卷全链路断言：① `normalizeWinPath(shortPath).toLowerCase() !== normalizeWinPath(longPath).toLowerCase()`（确为不同路径表达）；② `fs.realpathSync.native(shortPath)` 与 `fs.realpathSync.native(longPath)` 一致且 `fs.statSync(..., { bigint: true })` 的 `(dev, ino)` 完全相同（确指同一 OS 物理对象）。若宿主卷禁用了 8.3 短路径生成导致 OS 返回同路径，明确 `t.skip(...)` 如实跳过真卷用例；配套跨平台确定性可注入 `resolveReal` 8.3 单测（全 OS 恒绿）。
- [ ] **5.3 原位更新 4 份活体 Spec 与全量发版门禁**
  - 按 `AGENTS.md` 防腐铁律原位更新（淘汰被取代旧句，长期架构决策沉淀至文末 `## 变更决策与待偿债务`，不堆流水账）：
    - `docs/specs/runtime-packaging.md`（`path-lexical.ts`（拟新增）/`fs-atomic.ts`（拟新增）/`env.ts`、`@ovsr/platform` 无环守卫、`layout.ts` `options.env` 与解码后 UNC/ADS 守卫、`kernel-mutex.ts`、`scripts/fs-swap.ts` 薄委托、CI 中文空格 `TEMP`/`TMP` 门禁）
    - `docs/specs/kernel-store.md`（写事务外预解析工作区路径别名、零 DDL `t0` 物理锁身份快照防 Junction 改指漂移、`workspace-locks.ts`/`workspace-lookup.ts`、`case-engine-multi.ts` 信号调序与 `inFlightTasks` 边界、`lock.ts` 原子写）
    - `docs/specs/drivers.md`（`executable.ts` `EPERM` + UNC/ADS、`codex-exe.ts` 守卫、`workspace.ts`/`worktrees.ts` 禁裸 `'git'` 回退、`spawn-process.ts` 统一 `.cmd` 封装与 `hermes-exe.ts`/`defaultExecGit` 复用、`codex-gpt-outcome.ts` 托管单次归档与 K-02、`isSamePhysicalCheckout` 单源、`worktrees.ts`/`agy-acp.ts` 异步落盘/清理、`agy-acp-images.ts` 与 `matchDesktopProject`）
    - `docs/specs/case-protocol.md`（`case-launch-context.ts`/`dispatch-context.ts` 冻结 `t0` 物理快照复挂核验、`worker-context.ts`/`session-reuse-worker.ts` 图片去重、`agy-session-cleanup.ts` 同步契约、`mcp/src/roots.ts`/`validation.ts`/`board-mcp.ts`/`board-service.ts`/`board-queries.ts` 外部本地路径守卫）
  - 施工收口时清算 `docs/inbox.md` 中已完结的对应条目，并按 `AGENTS.md` 收口规范通过独立收尾提交 `git rm` 移除本 Plan 与配对 `-notes.md`。
  - 依次跑通全量门禁：`pnpm run test:spec`、`pnpm run verify`、`pnpm run test:all`、`pnpm run release`（确保工作树干净零残余）。

---

## 5. 验收标准

### 5.1 自动验证（全部必须绿灯）

1. **架构与文档守卫**：
   - `pnpm run typecheck` 三分层 `tsconfig` 零错误；
   - `pnpm run version:check`、`pnpm run test:spec` 全绿；
   - `tests/architecture/layers.test.ts`（含 Wave 1 增补的 `@ovsr/platform` 包内无环断言）与 `scripts/build-guards.ts` 全绿：7 包单向 DAG 无违规、`@ovsr/platform` 与 `@ovsr/ui` 包内均零循环依赖、`packages/platform/src/startup-guard.ts` 与 `runtime/run-mcp.mjs` 零 `node:sqlite` 字符串；
   - 确认 10 个冻结边界文件 `git diff` 零改动。
2. **核心行为回归**：
   - **路径身份、写锁与防 Junction 改指漂移**：历史 8.3 短路径 / 真实 Junction / `\\?\` 扩展路径持锁或复挂均正确兼容并拦截并发双写，且 SQLite `BEGIN IMMEDIATE` 写事务内零同步 `realpath` I/O；`t0` 取得写锁后无论复挂前还是运行中将 Junction 改指同仓另一 Worktree（即使 `commonDir` 一致），复挂必报 `worktree_identity_drift` 且原检出 `WT1` 仍受写锁保护；历史 direct 工作区 `J → WT1` 完成 Run R 且释放锁后将 `J` 改指 `WT2` 时，`sources[]` 与 `sourceRunId` 均按交付产生期 `t0` 物理归属对 `WT2` 拒收 `source_checkout_mismatch`、对原 `WT1` 及其等价别名继续放行；`J` 恒指 `WT1` 时正常兼容且不误拦同仓 `WT2`。
   - **对称本地路径守卫（含看板）**：UNC（含 `file:////server/share`）、设备路径与 NTFS ADS（含 `file:///C:/repo%3Aads`）在普通查询、派发、Roots 与看板 `overseer_board_list`（MCP/Sidecar/Store 三层）全部 Fail-Closed 拒收；合法 `\\?\C:\...` 与 `file://LOCALHOST/C:/repo` 正常放行，历史库内记录的容错物理折叠不中断看板列表。
   - **命令、Git Fail-Closed 与环境**：`EPERM` 与 `EACCES` 齐平识别 WindowsApps 非目录重解析点；`PATH` 仅含 UNC/ADS `git.exe` 时 `probeWorkspace` 与 `createWorktreeManager` 两路均 Fail-Closed 且零子进程拉起；本地 `git.cmd`/`hermes.cmd` 统一经 `/v:off /d /s /c` + `windowsVerbatimArguments: true` 承载含空格/中文/`()`/`&`/`!VAR!` 路径且对 `%`/`"` Fail-Closed 拒收；原生 `.exe`（含 `git.exe`）保持直连不受 `.cmd` 限制；`layout.ts` 与 `scripts/takeover-helpers.ts` 正确消费并清理大小写变体环境变量。
   - **单一归档与分层 FS**：托管 Codex 成功运行对 `report.md` 仅归档 1 次，跨 Run 来源读取正常，本地写失败保持 K-02 `failed/artifact_write_failed`（含 `originalStatus/Reason: 'completed'`）；`lock.ts` 写 `.tmp` 中途失败必清残余；`createFsArtifactWriter`、`freezeDelivery`（`files.json` 最后落盘）与 `agy-acp.ts` 异步路径零 `Atomics.wait`；`agy-session-cleanup.ts` 仍满足 `closeCase()` 返回后同步断言目录已删；`signals.ts` 独立 `wx`+幂等语义完整通过。
   - **多轮信号调序**：可控挂起 `SignalsPort` 下 `settled.reservedRunIds` 后继 Run 立即启动、信号释放后正常收口，且 `#pendingSignalPromises` 不阻塞 `/v1/admin/reload`。
   - **全量离线与发版门禁**：在含中文+空格 `TEMP`/`TMP` 的 Windows 环境下 `pnpm run verify`、`pnpm run test:all`、`pnpm run release` 全绿，且零孤儿进程与临时目录残留。

### 5.2 人工确认（合并前复核）

1. 复核 `git diff --stat` 与关键提交历史：确认 5 个 Wave 各自原子清晰、顺序依赖明确、零触碰 2.2 节冻结边界清单、无顺带扩散至非目标范围。
2. 复核 GitHub Actions Windows CI 实际运行日志：确认中文空格 `TEMP`/`TMP` 仅作用于测试步骤、真实 Junction（含改指防漂移）回归实跑通过、真实 8.3 短路径按 OS 物理对象一致性核验实跑或诚实跳过（绝无假绿）、且零超时/零孤儿进程残留。
3. 复核 4 份活体 Spec（`runtime-packaging.md`、`kernel-store.md`、`drivers.md`、`case-protocol.md`）与 `docs/inbox.md` 变更：确认契约原位更新准确无漂移，再批准收口提交 `git rm` 清理计划文档。
