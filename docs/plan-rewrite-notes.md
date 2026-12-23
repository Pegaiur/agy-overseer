# plan-rewrite-notes — 重写过程流式笔记

> 按 `AGENTS.md` Tier 2 纪律维护；完工回写各所属域 Spec 后随 `docs/plan-rewrite.md` 一并 `git rm`。

## 偏离与调整

- **Wave 0 · 根 `package.json` `devDependencies` 链接 7 个 `workspace:*` 包与三重守卫**：为使 `scripts/` 与 `tests/` 可通过 `@ovsr/*` 裸包名执行 `tsc` 与 Node 22 原生 `.ts` 直跑，根 `devDependencies` 显式链接全部 7 个私有子包；鉴于 Node/TS 向上解析会穿透根 `node_modules/@ovsr/*` 符号链接，物理隔离改由 `packages/*/package.json` 依赖声明校验 + `tests/architecture/layers.test.ts`（覆盖 `ImportTypeNode`、跨包相对路径逃逸阻断与 `@ovsr/protocol/ui` 可达闭包检查）+ `scripts/build.ts`（`metafile` 与产物 AST 断言）三重显式防线闭环。
- **Wave 0 · 静态包 CLI 编译期锁定 `mode: 'bundle'`**：`scripts/build.ts` 额外注入 `__OVSR_BUILD_MODE__: "bundle"` 并由 `bin.ts` 透传至 `createRuntimeLayout`，防止在源码共存仓根目录执行 `runtime/run-mcp.mjs` 时误降级为 `dev` 模式拉起 `.ts` 源码。
- **Wave 0 · 开发态默认 `PLUGIN_DATA` 按 profile 分目录**：`packages/platform/src/layout.ts` 开发态默认目录由 `dev-temp/plugin-data` 调整为 `dev-temp/<pluginName>-data`（`next` 为 `dev-temp/agy-overseer-next-data`，`release` 为 `dev-temp/agy-overseer-data`），配合 `x-ovsr-profile` 双向校验杜绝跨通道串台。
- **Wave 0 · `packages/ui/tsconfig.json` 保持 `NodeNext`**：实测导入 `@modelcontextprotocol/ext-apps/app-with-deps` 与 `zod` 在原生 `NodeNext` + `skipLibCheck: true` 下完全通过，保留更严格的 `NodeNext`。
- **Wave 0 · 静态打包产物目录 `.gitignore`**：将仓根 `runtime/` 加入 `.gitignore`（与既有 `dist/` 一致），避免本地 `pnpm build` 生成物污染工作树；系统测试通过 `--out-dir=<temp>` 在仓外零 `node_modules` 临时目录实测。
- **Wave 0 · Gate 0 终审收口（非字面量模块加载拦截与 `@ovsr/store` `node:*` 口径澄清）**：采纳 `w0_reviewer_gpt` 对非字面量 `import(expr)` / `require(expr)` / `createRequire` / `getBuiltinModule` 的拦截建议，在 `scripts/build.ts` 与 `tests/architecture/layers.test.ts` 双端补齐拦截与负向自检；针对 `@ovsr/store` 使用 `node:fs`/`node:path` 的意见，核实 `@ovsr/store` 属 5 个 Node 包之一且 Wave 1+ 需使用 `node:fs`/`node:path`/`node:crypto`，核心红线为 `node:sqlite` 仅允许动态加载，故在 `runtime-packaging.md` 与 `plan-rewrite.md` 澄清口径、不做过度封装。
- **Wave 1 · Batch W1A 落盘拆分与契约细节**：在 `@ovsr/protocol` 补齐 11 公开错误码映射与封闭 13 字段 `buildMcpErrorResultBranch`、`canonicalIntent`、`normalizeSingleDispatch`、`decideSingleSettlement`、`legacy-compat.ts`（73 行，严格 `<= 80` 行）与纯 `type` Port；在 `@ovsr/platform` 落地 `workspace.ts`、`env.ts`、`process-tree.ts`、`signals.ts`（由 `RuntimeLayout.signalsDir` 隔离派生）与 `IpcClient` 明确未投递单次重连；在 `@ovsr/store` 按职责拆分 `schema.ts`、`db-types.ts`、`writes-start-run.ts`、`writes-settle.ts`、`writes-control.ts`、`queries.ts`，严格保持动态 `await import('node:sqlite')` 与单文件 `<= 620` 行（远低于 `800` 行硬上限）。
- **Wave 1 · Batch W1A 盲审定向修复（8 项 P1 + 3 项收口）**：
  1. `process-tree.ts` 阶段 1 将 `sendProtocolCancel()` 与剩余优雅预算及退出事件做 `Promise.race`，超时/提前退出置 `protocolStop = false` 并提前吞掉滞后 rejection 防 `UnhandledPromiseRejection`；
  2. `process-tree.ts` 在各阶段判定及强杀前同步核验 `child.exitCode !== null || child.signalCode !== null` 刷新退出状态，根治退出监听顺序导致对已退出 PID 追杀；
  3. `ipc.ts` 任何响应（含 503/409）先核验非数组对象、`ipcMajor === 4`、合法非空 `instanceId` 与合法 `profile`，跨 profile 的 503 不得归类同通道 `offline`；
  4. `ipc.ts` 重连继承首次请求级 `expectedInstanceId` / `expectedProfile` 约束（仅允许显式刷新 `instanceId`，严禁丢失或跨 profile 切换）；
  5. `schema.ts` 将空库检查与建表包入同一 `BEGIN IMMEDIATE` 事务，并对已有库使用 `PRAGMA table_list` 核验 4 表 `strict = 1`；
  6. `domain.ts` / `settlement.ts` / `writes-settle.ts` 收紧 `ExitFact` 仅投影白名单结构化枚举（`EXIT_FACT_ACTIONS` / `EXIT_FACT_OUTCOMES`），凡 `invalid_action` 或未验证动作彻底剥离原始 `action`/`outcome`；
  7. `writes-settle.ts` 读取 `runs.send_state`，仅 `send_state === 'none'` 允许认定 `cancelled_before_send`，已发出/已绑定按普通 `cancelled` 或强降 `unknown` 落 `waiting` 且不自动退款/关案；
  8. `settlement.ts` 将 `runStatus === 'unknown'` 判定置于 `stoppedDuringSettlement === true` 之前，确保 `unknown` 恒落 `waiting / fault / run_unknown` 并保留 `stoppedDuringSettlement: true` 与 `unresolvedRunIds`；
  9. 收口 `writes-start-run.ts` 空串/纯空白 `sessionKey`/`memoryKey` 归一化为 `null`、`writes-control.ts#finalizeStopControlTx` 核验 `action === 'stop'` 且非 `pending` 幂等返回不覆写，以及 `runtime-packaging.md` `RuntimeLayout` 补列 `signalsDir`。
- **Wave 1 · Batch W1B 垂直闭环落盘**：
  - `@ovsr/protocol` 新增 `wait.ts`（5 态 `WaitOutput` 与严格 `parseWaitId`）并扩展 `ports.ts` 纯 `type` Port 接口；`@ovsr/store` 补齐 `writes-case-control.ts`（`pauseCaseTx` / `closeCaseTx`）与 `listPendingWakesRead`；`@ovsr/drivers` 补齐 `DriverAdapter`/`DriverRunHandle`/`FakeDriver` 并保持 3 个真实驱动 `implemented: false` 不破坏 `./probe`；
  - `@ovsr/sidecar` 拆分为 `case-engine.ts`（`single` 串行队列、冻结产物落盘限 180/400 预览、两事务 `stop`、`recover` + `pendingWakes` 补发清除）、`service.ts`（`dispatch`/`case`/`stop`/`query`）、`http-server.ts`（`/v1/health`、`/v1/call` 256KiB 限流与 `Host`/`Origin`/loopback 校验、`/v1/admin/reload` 原子排空门禁与 300s 空闲退出）与 `lock.ts`，`entry.ts` 保持零自启并按序关停（IPC → disposeAll → signals.flush → Store → 内核锁）；
  - `@ovsr/mcp` 拆分为 `validation.ts`（封闭输入、`salon.` 前缀拦截、`-32602` 与 13 字段错误包装）、`roots.ts`（500ms 超时、同代单飞、`listChanged` 缓存）、`wait-orchestrator.ts`（5 态 `overseer_wait`、入口锁段、`.done` 监听与终核重查）与 `wait-budget.ts`（512 KiB 4 步 UTF-8 JSON-RPC 字节裁剪）；打通 5 无头核心工具，其余 5 工具诚实返 `UNSUPPORTED`；
  - 补齐 Gate 1 全部 8 大事故接缝测试（含真实 Sidecar 进程强杀崩溃恢复与仓外零 `node_modules` 静包全闭环），并在 `tests/support/test-env.ts` 剥离测试运行器可能继承的外层 `AGY_OVERSEER_WORKER_ROLE`，确保在 Worker 自举环境下非防递归测试稳定运行。
- **Wave 1 · Batch W1B 双席盲审返工合修**：
  1. `case-engine.ts`（拆出 `engine-helpers.ts`）修复启动窗口 `adapter.start()` 返回句柄后复核 `#frozenRuns` 补发 `handle.stop()`；持久化合并 `handle.stop()` 与 `outcome` 停稳证据（未停稳证据绝对优先，强制降 `unknown` 保留占位），同步修复 `writes-settle.ts` `delivery.status` 一致性；`stop(requestId)` 按 `requestId` 单飞复用防并发重复停止，定稿回执 `stoppedRunIds` / `unresolvedRunIds` 严格互斥；冻结产物落盘失败降级 `failed/artifact_write_failed` 不静默收敛；`getAdapter` 移入 `try/catch` 兜底；
  2. `lock.ts` 与 `sidecar-launcher.ts` 探活强校验 `health.ready !== false && health.draining !== true`，根治排空中旧实例被误判复用破坏 reload 与 503 单次重连；
  3. `writes-case-control.ts#pauseCaseTx` 禁止在途活跃 Run 绕过 `stop` 直接暂停，`writes-settle.ts#recoverTx` 对非 `running` 孤儿 Case 纵深补记 Run 级 wake，`pauseCase`/`closeCase` 非重放补发段级 `.done` 信号；`queries.ts#getActivityCountsRead` 改为精确 SQL `COUNT(*)` 消除 100 条分页截断；
  4. `intent.ts` + `service.ts` 统一 `maxRuns` 归一化进 `canonicalIntent` 消除预算与幂等意图分裂；
  5. `validation.ts` 补全按 `action`/`view` 的本地必填参校验（`-32602`）；`wait-orchestrator.ts`（拆出 `wait-validate.ts`）实现入口并发隐式锁段 + 二次去重后再检 32 上限、全阶段单调截止线约束与终核超时必落 `error`（严禁旧缓存伪造终态）、`WaitItem.errorCode` 统一经 `mapToPublicErrorCode` 映射；
  6. 第二轮收口：`case-engine.ts` 通过 `#activeStopPromises` 让结算前必等待在途 `handle.stop()` 停稳证据归并、`#inFlightStops` 校验 `canonicalIntent` 防并发换目标绕过 `REQUEST_CONFLICT`；`http-server.ts` 新增 `activeHandlers` 与 `service.ts#isDraining` 纵深护栏防客户端断连后异步探测绕过排空；`wait-orchestrator.ts` 入口隐式锁段同步锁存同 Case 显式未来段错误，`wait-validate.ts#runWithDeadline` 返回时刻二次复核单调截止线，`roots.ts` 补齐内部超时竞速兜底；
  7. 第三轮（W1B 定向根治 7 项缺陷 + 2 项小清理 + 复审 3 项收口）：
     - 缺陷 1：`case-engine.ts` 将纯辅助迁至 `engine-helpers.ts`（`case-engine.ts` 为 `716` 行，宽裕低于 800 行硬上限），在 `writeFrozenReportArtifact` 后与 `#settleStartFailure`/`#settleCancelledBeforeSend` 提交结算事务前同步摘除 `#activeHandles` 并循环排空 `#activeStopPromises`，且在 `#executeRun` `finally` 兜底排空后再清理 `#stopEvidenceByRun`，杜绝账本提前放锁、回执分裂与 Map 滞后写回泄漏；
     - 缺陷 2：`packages/mcp/src/entry.ts#callSidecar` 按 `op` 放宽 IPC 超时（`stop` 默认 `20_000 ms` >= `15_000 ms`，其余写操作默认 `10_000 ms`，读操作默认 `5_000 ms`，支持 `ipcTimeouts` 注入），并为写操作预先确定稳定 `requestId`，在 `WRITE_UNCERTAIN` 等不确定写入错误中保留可查询 `requestId`；
     - 缺陷 3：`packages/sidecar/src/service.ts` 与 `packages/mcp/src/validation.ts` 对全部写操作入口（含 `case` 的 `pause`/`close`/`release`）严格校验工作区选择器类型（拒空白/非字符串）与互斥，凡路径字段（`projectPath`/`cwd`/`workspacePath`/`targetPath`）与 `projectId` 双传一律报 `INVALID_INPUT` 防污染 `projectId -> project_root` 映射；
     - 缺陷 4：`packages/sidecar/src/case-engine.ts`（`#externalStopRuns` + `#activeStopExternalTrackers` + 适配器能力兜底）与 `engine-helpers.ts#buildFinalStopReceipt` 修复 `capabilities.stop === 'external'` 驱动在 500ms 窗口或启动窗口延迟返回句柄后自然完成/无证据取消被误计入 `stoppedRunIds` 的缺陷（在途或未核实外部停稳归 `unresolvedRunIds`，自然完成如实披露 `runStates` 绝不伪造本地停止成功）；
     - 缺陷 5：`packages/sidecar/src/case-engine.ts` 与 `entry.ts` 发布运行态后后台启动 `flushPendingWakes()`（不阻塞返回 `close` 句柄与 CLI 退出信号注册），将其计入 `inFlightTasks`（补发期间 `reload`/空闲退出返 `409 BUSY`），并在关停流程经 `flushSignals(200)` 有界等待补发收口；
     - 缺陷 6：`packages/mcp/src/wait-orchestrator.ts` 在终核恢复为 `pending` 且仍处于等待预算内（`nowMs() < loopDeadline`）时继续循环等待直至满足条件或真正到期，同时移除 `wait-validate.ts#createSignalDirectoryWatcher` 等待定时器的错误 `unref()`；
     - 缺陷 7：`packages/sidecar/src/service.ts#handleDispatch` 将既有 `requestId` 控制帖查询与幂等比对前移至驱动可用性校验之前，确保已有 `requestId` 改换不可用驱动名严格报 `REQUEST_CONFLICT` 而非 `UNSUPPORTED`/`DRIVER_UNAVAILABLE`；
     - 小清理：`packages/sidecar/src/http-server.ts` 在 `POST /v1/admin/reload` `sendJson(res, 202, ...)` 后补 `if (res.closed || res.destroyed) scheduleExitAfterFlush();`。
- **Wave 2 · Batch W2A 落地与 4 轮双盲审收口（`@ovsr/drivers` 公共 ACP、`agy-acp`、`worktrees` 与统一 `source-context`）**：
  - `@ovsr/protocol` 新增 `drivers.ts` 并在 `domain.ts`/`ports.ts` 增量扩展能力交集、`ReviewBasis` 三态、`UsageSummary`、`ImageAttachmentSpec`、`WorktreeAttachment`/`WorktreeFreezeResult` 与 `DriverStartContextPort`（保持零 `node:*`/零 DOM）；`@ovsr/platform` 新增 `executable.ts`（含 Windows 跳过无扩展名 POSIX shim 优先命中 `.cmd`/`.exe`）；
  - `@ovsr/drivers` 落地完整 `DriverRegistry`（三平级能力交集与报错推荐、禁自动降级）、`acp-transport.ts`（NDJSON JSON-RPC 2.0、背压非失败、15s 超时、保留 `stdin` error 吸收器防滞后 `EPIPE`、移除 `waitStdoutDrained` `unref()` 防提前退出）、`acp-session.ts`（`session/resume` 禁降级 `session/new`、`requested`/`observed` 配置分离）、`acp-lifecycle.ts` + `acp-lifecycle-helpers.ts`（单调 8s 停稳预算、阶段 1 预留 `endStdin()` 退出余量、权限拒绝同步锁存不覆盖已有停止首因、真实 `end_turn` 独立锁存、`preStartBlocked` 边界与实际投递确认后才落账三项交付元数据）；
  - 落地 `agy-acp.ts`/`agy-acp-images.ts`/`agy-acp-usage.ts`（`baseEnv.PATH` 透传、PNG/JPEG 魔数与 5/12 MiB 上限、原生 Wire `usageSummary` 不伪造 0、持久目录物理基目录归属校验防 Junction 跨成员串用、POSIX `detached` 进程组）、`worktrees.ts`/`worktree-diff-parse.ts`/`worktree-review-basis.ts`（`cat-file -t === 'tree'`、`-c color.ui=never --no-color`、保留合法尾随空格与 Unicode 码点、双向重挂 + `scope` 裁剪/`outOfScope`/`scopeGaps` + `ReviewBasis` 三态与 rework 对比）、`source-context.ts`/`source-context-helpers.ts`（贯通 `entryPaths` 渲染 `[必读契约与入口]` 与 delta 省略、`changes` 双向清单/补丁覆盖校验、GPT `default` 纯新增/补丁分支与 `scopeGaps` 复核）；
  - R4 终审后的 8 项精确缺陷已由协调者就地合修并补齐 `tests/unit/drivers/w2a-r4-regressions.test.ts`；全仓单文件严格 `<= 800` 行，4 档验证 + 构建全绿（`test:all` `103/103 PASS`，`run-mcp.mjs=99,664 B`、`run-sidecar.mjs=220,935 B`、`board.html=439,631 B`）。
- **Wave 2 · Batch W2B（Gate 2 闭环）落地与 R3 收口**：
  - `@ovsr/sidecar` 注册真实 `agy-acp` 与 `WorktreeManager`（零测试后门），拆出 `dispatch-context.ts` 与 `dispatch-parse.ts` 贯通 `entryPaths`/`imagePaths`/`scope`/`sourceRunId`/`sourceMode`/`worktree`/`reuse`、`prepareCaseContext`、`onBound`（不改 `send_state`、不写 `delivered*`）与 `onStarted`（发送确认后落账 `delivered*` 与成对 `sessionKey`+`acpSessionId`）；`@ovsr/store` 补齐 `updateRunBinding`、`markStarted(binding)` 与既有 `direct` 工作区防坐标覆写；`scripts/build.ts` 升级 `requiredInputs` 校验目标产物的 `bytesInOutput > 0`；
  - 首落 `docs/specs/drivers.md`（128 行，注册至 `AGENTS.md`）并更新 `docs/specs/runtime-packaging.md`（172 行）；补齐 `gate2-sidecar-drivers.test.ts`、`gate2-bundle-acp.test.ts`、`gate2-rework-regressions.test.ts` 与 R3 6 项精确修复的 `gate2-r3-regressions.test.ts`（`worktree ↔ direct/worktree` 同检出 `sourceCheckoutRoot` 互通、`reuse` 重挂物理检出漂移阻断 `worktree_identity_drift`、无关 `direct` 不覆写 `cwdRel`、能力预检补齐 `resumeSession` 与隔离树 `reuse`、MCP 与协议共享 `scope`/`entryPaths` 归一化）；Gate 2 全绿（`test:all` `114/114 PASS`）。

## 债务记录（文件#符号 + 偿还条件）

- `scripts/build.ts#buildAll`：本机实测运行环境为 **Node.js `v22.22.3`**（pnpm `11.28.5`，Windows）；W1B 实测静态产物使用 `esbuild` `target: 'node22'`、`format: 'esm'`、外部仅 `node:*`（`run-mcp.mjs` `97.1 KiB` / `99,439 B`、`run-sidecar.mjs` `203.6 KiB` / `208,462 B`、`dist/board.html` `429.3 KiB` / `439,631 B`），按语法与 API 兼容终端用户基线 Node `>=22.13.0`（无依赖 `22.14+` 专有运行期 API），但尚未在 `22.13.x` 实机验证。**偿还条件**：在 Node `22.13.x` 环境或 CI 矩阵实跑仓外零 `node_modules` 冒烟测试后清偿。
- `packages/mcp/src/entry.ts#createMcpServer`：Wave 1 W1B 已贯通 5 无头核心工具（`overseer_dispatch`/`overseer_case`/`overseer_query`/`overseer_stop`/`overseer_wait`）、双向 `roots/list`、Worker 防递归与 512 KiB 4 步裁剪；其余 5 个 Desktop 增配工具在 `tools/list` 规范列出并诚实返 `UNSUPPORTED`，待 Wave 5 补齐。**偿还条件**：Wave 5 补齐 10 工具完整 MCP Server 后清偿。
- `packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx`：Wave 1 W1A 已落地 4 表 `STRICT` Schema（`user_version=5`）、10 索引、`single` 单事务结算推进、`recover()`、两事务 `stop` 与 `releaseRun`；多代理协作模板（`consult`/`review_loop`/`salon`）、`SAVEPOINT` 局部回滚与盲审可见性过滤待 Wave 3 补齐。**偿还条件**：Wave 3 补齐多代理协作事务推进与盲审过滤后清偿。

## 意外发现

- **Node.js 22 Keep-Alive 复用 Socket 导致写后断线误判**：`packages/platform/src/ipc.ts#IpcClient` 首版仅监听 `socket.on('connect')` 置位 `requestDispatched`，复用了 `http.globalAgent` keep-alive 连接的写请求不会再次触发 `connect`，导致写后断连被误归为 `SIDECAR_UNAVAILABLE`。已改为检查 `req.reusedSocket || (!socket.connecting && Boolean(socket.remoteAddress))` 并结合 `req.once('finish')` 准确归类为 `WRITE_UNCERTAIN`（`retryable: false`）。
- **失效锁回收竞态根治（升级为 OS 内核级排他互斥锁）**：第二轮盲审使用双 Worker 屏障实证：任何依赖“按共享路径 `unlink` 删除陈旧 `.reclaim` 锁”的协议仍存在 TOCTOU 双启动竞态。已彻底移除 `.reclaim` 路径删除逻辑，改为按 `pluginDataDir` 派生的 OS 内核排他端点（Windows `\\.\pipe\ovsr-sidecar-lock-<hash>` / Linux `\0ovsr-sidecar-lock-<hash>`），持有进程崩溃后由内核自动回收、竞争者绝不删锁；同步补齐双 Worker `SharedArrayBuffer` 屏障并发回归测试，实证严格仅 1 实例启动。
- **同步 `require('node:sqlite')` 与 Keep-Alive 监听器泄漏**：统一将 `require('node:sqlite')` 与 `createRequire(...)('node:sqlite')` 在源码守卫（`tests/architecture/layers.test.ts`）和构建产物 AST 断言（`scripts/build.ts#assertNodeBundleIsolation`）中纳入同步加载拦截；同步修复 `packages/platform/src/ipc.ts#IpcClient` 对复用 keep-alive socket 重复挂载 `connect` 监听器导致的 `MaxListenersExceededWarning`（20 次连续复用请求验证零警告）。
- **独立隔离 Worker 冷导入校验**：将 `tests/integration/gate0-workspace.test.ts` 的 `entry.ts` 零自启验证升级为独立 `worker_threads` 冷导入（绕过主线程模块缓存，绑定独立 `OVSR_PLUGIN_DATA` 观察目录并核验活动 `Server` 句柄为 `0`）。
- **多层未创建路径穿透目录链接（Junction）**：`realpathSafe` 仅向上查 1 层父目录会在 `link/sub1/sub2` 下退化为未解引用路径。已改为循环向上溯源最近已存在祖先目录，且对 `forbiddenDirs` 同样经 `realpathSafe` 归一化，并过滤空串环境变量防止回退 `process.cwd()`。
- **`@modelcontextprotocol/ext-apps` 子路径选型**：`./app-with-deps` 自包含浏览器端依赖，打包内联到 `dist/board.html` 后总大小约 `429.3 KiB`（远低于 `10 MiB` 门禁），零 `node:`、零 `innerHTML`、零 5 个主持工具令牌。

## 阻塞根因

- 暂无阻塞；双席盲审反馈的全部阻塞项与非阻塞建议均已在原工作树完成合修并通过全量回归验证。
