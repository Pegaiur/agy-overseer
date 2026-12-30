# plan-test-ci-stability：测试确定性、跨进程隔离与 CI 挂死护栏专项（分支 A）

> 状态：施工中

## 目标与非目标

### 核心目标

在**零改动任何生产/脚本契约**的前提下，先治本测试自身的跨进程隔离漏口、流式 UTF-8 多字节损坏、假等待与强杀清理竞态，以及 CI/Release 挂死烧配额缺口，为后续分支 B（生产跨平台路径与原子 FS 治本，目标：`docs/plan-win-fs-path-hardening.md`）提供干净、可信、可复现的验证底座：

1. **收拢 `tests/support/` 基础测试原语**：扩展 `tests/support/test-env.ts` 默认隔离 `TEMP`/`TMP`/`TMPDIR` 并提供父子 `layout` 对齐构造器与大小写不敏感环境变量辅助；拆分新增零 `node:child_process` 依赖的 `tests/support/test-fs.ts`（拟新增）、`tests/support/test-wait.ts`（拟新增）以及专司子进程、两阶段清理与 stdio RPC 的 `tests/support/test-process.ts`（拟新增），统一 `makeRealTempDir`、`rmTempDirSafe`、诚实 `waitUntil`、`killAndWaitChild`/`killPidAndWait`、`stopDetachedSidecarByDataDir`、`runTeardown` 与流式 UTF-8 RPC 客户端，并明确区分三类超时（`business` / `rpc` / `cleanup`）。
2. **全量治本高危系统测试与核心公共 Harness**：修复全部拉起真实子进程的系统测试（`gate0`/`gate1`/`gate2`/`gate3`/`gate5`/`gate6-release-and-takeover`/`cross-repo-cold-start`/`local-install`/`local-install-swap-and-archive`）与核心共享夹具（`cold-start-harness.ts`、`gate3-harness.ts`、`v6-w2-r2-harness.ts`、`v6-w3a-r1-harness.ts`、`w4-rework-harness.ts`、`fake-acp-worker.ts`、`in-process-child.ts`），彻底消除 6 处系统测试 UTF-8 跨块损坏、父子 `layout` 错配、`gate1` 强杀前静默等待与重启后同步读异步 `.done` 的竞态、外层 RPC 与业务等待超时撞车、懒启 Sidecar 尚未持锁/写盘阶段的孤儿泄漏，以及无界退出等待与仅判 `exitCode` 漏判 `signalCode` 导致的清理挂起。
3. **定点收口高危集成测试与规范缺口**：补齐 `tests/integration/capability-aware-images.test.ts` 遗留 2 处缺口、全仓 `tests/` 全部 6 处环境变量大小写敏感读取，以及按 3 条硬竞态判据甄选出的 12 个高危集成测试。
4. **补齐 CI / Release 挂死护栏**：在 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 补齐作业级与测试步骤级 `timeout-minutes` 护栏，避免挂死烧满 360 分钟配额。

### 严格边界与明确非目标（反过度防御裁剪）

- **零生产/脚本契约改动**：严禁修改任何 `packages/*`、`scripts/*`、`plugin/*` 或 `package.json`（保留 `package.json` 现有 `--test-concurrency=2` 不变；`packages/platform/src/layout.ts:226` 忽略 `options.env` 的生产修复与 `scripts/takeover-helpers.ts` 保持原样，留归分支 B 处理；本分支纯在测试侧通过显式透传 `tempDir`/`homeDir`/`env` 对齐父子 `layout`）。
- **不做 187/270 全仓稳定单测盲目大扫荡**：纯内存/单文件稳定单元测试（如仅读写小临时文件且 `waitUntil` 已诚实抛错的用例）遵循「触达即迁」，不机械翻修，避免无收益变更噪音。
- **不盲目拉高所有 `waitUntil` 超时掩盖竞态**：仅将静默返回循环改为诚实抛错、将同步读异步副作用改为状态等待、将外层 RPC 超时与业务 `timeoutSec` 拉开显式余量，不通过拉大超时掩盖真实死锁或慢探测。
- **不在分支 A 提前开启中文空格 `TEMP`/`TMP`/`USERPROFILE` 或 Windows 8.3 短路径 CI 门禁**：该门禁会触发尚未在分支 B 修复的存量生产路径/FS 缺陷，留归分支 B 末尾与生产治本同批开启；同样不改动 `.github/workflows/release.yml` 默认 ASCII 检出路径（保留作 CI Unicode 检出路径的对照基线）。
- **不引入新的 AST / 行数 / 测试命名门禁**：不新增任何架构守卫规则，不破坏 `tests/architecture/test-hygiene.test.ts` 对 `tests/unit/` 严禁导入 `node:child_process` 的约束。
- **不破坏既有 `tests/support/*` 合法行为契约**：保留 `IsolatedOfflineEnv.cleanup(): void` 同步签名（兼容全部同步单测），保留 `gate3-harness.ts`、`v6-w2-r2-harness.ts`、`v6-w3a-r1-harness.ts`、`w4-rework-harness.ts`、`cold-start-harness.ts` 既有公开导出形态。

## 关键契约与状态转移边界

> 对应 `AGENTS.md`「原型预审触发线（非 UI 协议 / 状态机改动）」，先冻结共享测试原语的「输入 / 预期转移 / 禁止行为」契约表。

| 原语 / 符号 | 输入与场景 | 预期行为与状态转移 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| `createIsolatedOfflineEnv`（`tests/support/test-env.ts`） | 省略或传入 `rootDir`、`tempDir`、`overrides` | ① 规范化 `rootDir`（`realpathSafe`）并默认创建 `defaultTempDir = path.join(rootDir, 'tmp')`（若显式传 `options.tempDir` 则规范化并确保存在）；② 在应用 `overrides` 前大小写不敏感写入单一规范键 `TEMP`、`TMP`、`TMPDIR`（清除宿主机 `Temp`/`Tmp` 变体）；③ **有效临时目录单一归属**：若调用方经 `overrides` 显式覆写了非空 `TEMP`/`TMP`/`TMPDIR`，`iso.tempDir` 按与 `os.tmpdir()` 一致的平台优先级（Windows：`TEMP`→`TMP`→`TMPDIR`；POSIX：`TMPDIR`→`TMP`→`TEMP`）同步解析为该覆写后的有效目录（`realpathSafe`），避免 `iso.tempDir` 与子进程实际 `os.tmpdir()` 错位；④ `cleanup(): void` 保持同步并仅删除自建 `rootDir`（绝不误删调用方传入或经 `overrides` 指定的外部临时目录），新增 `cleanupAsync(): Promise<void>` 走 `rmTempDirSafe` | 禁止改坏 `cleanup()` 同步签名；禁止删除调用方传入或 `overrides` 指定的外部目录；禁止在 `overrides` 覆写 `TEMP`/`TMP`/`TMPDIR` 后仍令 `iso.tempDir` 指向旧默认路径造成父子错位 |
| `createIsolatedRuntimeLayout`（`tests/support/test-env.ts`） | `(offlineEnv, layoutOptions)` | 调用 `createRuntimeLayout` 时默认透传 `homeDir: offlineEnv.homeDir`、`tempDir: offlineEnv.tempDir`、`env: offlineEnv.env`（按 `layoutOptions.tempDir` → `offlineEnv.tempDir` 顺序解析；当调用方用 `overrides` 显式置 `undefined` 删除某临时键做负向测试时，以显式 `layoutOptions.tempDir` 为准），确保分支 A 未改 `packages/platform/src/layout.ts:226` 时父进程 `layout.{signalsDir,worktreesDir}` 与子进程有效 `os.tmpdir()` 严格一致 | 禁止修改 `packages/platform/src/layout.ts`；禁止仅传 `env` 而漏传 `tempDir`/`homeDir` |
| `makeRealTempDir` / `rmTempDirSafe`（`tests/support/test-fs.ts`（拟新增）） | `prefix` / `(dir, { timeoutMs?, intervalMs? })` | `makeRealTempDir` 返回 `realpathSafe(fs.mkdtempSync(...))`；`rmTempDirSafe` 在 deadline 内仅对 `EBUSY`/`EPERM`/`ENOTEMPTY`/`EACCES` 异步退避重试，`ENOENT` 幂等成功，超期仍未删净时抛出 `TestTimeoutError(kind='cleanup')`（附原 `cause`）；全模块零 `node:child_process` 依赖 | 禁止静默吞掉超期删除错误（避免隐藏僵尸进程/未关 SQLite 句柄）；禁止在 `tests/support/test-fs.ts`（拟新增）引入 `node:child_process` |
| `waitUntil` / `TestTimeoutError`（`tests/support/test-wait.ts`（拟新增）） | `(predicate, { timeoutMs, intervalMs?, label?, kind? })` | 支持同步与异步 `predicate`；条件成立立即返回（并提供 `waitUntilValue` 返回首个非 nullish 结果）；超时**必抛** `TestTimeoutError`（含 `kind: 'business' \| 'rpc' \| 'cleanup'`、`timeoutMs`、`label`）；全模块零 `node:child_process` 依赖 | 禁止超时静默返回 `undefined`/`false`；禁止无意义拉大默认超时掩盖死锁 |
| `killAndWaitChild` / `killPidAndWait` / `waitForChildExit` / `stopDetachedSidecarByDataDir` / `runTeardown`（`tests/support/test-process.ts`（拟新增）） | `ChildProcess`、独立 `pid`、`pluginDataDir` + `{ knownPid?, lazyStartAttempted?, preLockProbeMs?, timeoutMs? }` 及 `{ stopProcesses, removeDirs }` 两阶段清理 | ① **双态退出判定、Windows 强杀兜底与有界等待**：`waitForChildExit` 与 `killAndWaitChild` 均以 `child.exitCode !== null \|\| child.signalCode !== null` 识别已退出（正常退出与信号退出均立即返回，绝不再等不会重发的 `exit`）；仅在双态均为 `null` 时触发强杀（防退出后 PID 复用误杀；Windows 优先经 `taskkill /PID <pid> /T /F` 必传 `windowsHide: true` 与有界 `timeout`，**若 `taskkill` 非零退出、报错或超时，必须立刻降级执行 `child.kill('SIGKILL')` / `process.kill(pid, 'SIGKILL')`** 保留受限 Windows 环境下的真实回收能力，POSIX 直接发 `SIGKILL`）；② `ChildProcess` 显式等待 `exit` 与 `close` 收敛（或销毁残留 stdio 后等待退出），独立 PID 轮询 `process.kill(pid, 0)` 至 `ESRCH`（`EPERM` 视为仍存活）；超时抛 `TestTimeoutError(kind='cleanup')`（业务等待子进程自行退出场景支持指定 `kind='business'`）；③ **`stopDetachedSidecarByDataDir` 诚实区分懒启结果并 Fail-Closed（`packages/mcp/src/sidecar-launcher.ts:188-223` → `packages/sidecar/src/lock.ts:153-169`）**：返回 `{ status: 'stopped' \| 'not_started', pid: number \| null }`——在 `mcpChild` 停稳后核查 `knownPid`、磁盘 `sidecar-runtime.json`/`sidecar.lock` 与 `tryAcquireSidecarKernelMutex(pluginDataDir)`；若**已有 PID 或内核锁被持**，强杀等待 `ESRCH` + 内核锁释放后返回 `stopped`；若**`lazyStartAttempted === false`**（确实未触发 `tools/call` 懒启）且无 PID、内核锁空闲，零空等返回 `not_started`；若**`lazyStartAttempted === true` 且无 PID、内核锁暂空闲**，进入有界预持锁探测窗（默认 `preLockProbeMs = 1_500ms`，每 `25ms` 轮询磁盘双文件与内核锁），窗内捕获即强杀等待 `ESRCH` + 锁释放后返回 `stopped`；**若探测窗期满仍无 PID 且内核锁空闲（无法确认脱离的子进程是否会在窗外晚到持锁，包括 Linux 抽象套接字删目录不报锁错场景），直接默认 Fail-Closed 抛出 `TestTimeoutError(kind='cleanup')`**（绝不将其当作清理成功而放行 Phase 2 删目录）；④ `runTeardown` 严格分两阶段：**Phase 1** 对全部独立进程/句柄停稳步骤执行 `Promise.allSettled`（单个进程清理失败**绝不阻断**其余独立进程清理）；**Phase 2** 仅在 Phase 1 全部成功（0 失败项）后，才对 `removeDirs` 执行 `Promise.allSettled(rmTempDirSafe)`；若 Phase 1 存在失败则**跳过** Phase 2 删目录并汇总抛出 Phase 1 清理错误 | 禁止仅判断 `exitCode === null` 而漏判 `signalCode`；禁止无界 `child.once('exit', ...)` 等待；禁止发完 `taskkill`/`SIGKILL` 后盲睡固定毫秒即返回；禁止忽略 `windowsHide: true` 或在 `taskkill` 失败/超时后放弃 `child.kill('SIGKILL')` 兜底；禁止在 `lazyStartAttempted === true` 探测窗期满后将其当成清理成功并放行 Phase 2 删目录；禁止在 Phase 1 任一进程清理抛错时继续执行 `rmTempDirSafe` 删目录 |
| `createUtf8LineSplitter`（`tests/support/test-wait.ts`（拟新增））与 `createStdioJsonRpcClient`（`tests/support/test-process.ts`（拟新增）） | `ChildProcessWithoutNullStreams` + 可选 `roots/list` 响应器 | ① 基于 `node:string_decoder` `StringDecoder('utf8')` 拼接跨 chunk 多字节字符，并在 `stdout` `end` 事件调用 `decoder.end()` 刷新尾帧；② 仅在 `stdout` `end` 完成且子进程触发 `close` 后，才将未决 RPC waiter 以含 `stderr` 摘要的错误提前拒绝；③ `waitResponse` 超时抛 `TestTimeoutError(kind='rpc')`；④ `callTool`/`callToolRaw` 当参数含 `timeoutSec`（如 `overseer_wait`/`overseer_submit_wait`）时，自动校验/保证外层 RPC 超时至少为 `timeoutSec * 1000 + headroomMs`（默认 `10_000ms`），若显式传入 `timeoutMs <= timeoutSec * 1000` 立即 Fail-Fast 抛参数错；⑤ 暴露只读状态 `hasSentToolCall(): boolean`（凡经 `send`/`callTool`/`callToolRaw` 发送过 `method === 'tools/call'` 即置 `true`，供清理阶段精确区分「已触发懒启」与「仅 `initialize`/`resources/read` 确实未启动」）；⑥ `close()` 先 `stdin.end()` 优雅等待，超时升级 `killAndWaitChild` | 禁止逐块 `chunk.toString('utf8')` 拼接；禁止在子进程 `exit` 事件抢跑拒绝未决 waiter（防 `stdout` 尚未排空）；禁止 `close()` 发完 `SIGKILL` 直接 `resolve()`；禁止外层 RPC 超时 `<=` 内层 `timeoutSec * 1000` |

## 分波清单

> 共切分为 **4 个独立可验证、可独立提交的小批次**；每批均可单独 `typecheck` + 局部定向快检验证，提交粒度清晰、可独立回退。

### Wave 1 · `tests/support/` 基础测试原语收拢与单测自证

- [ ] **W1-1 扩展 `tests/support/test-env.ts`**：
  - 导出 `getEnvCaseInsensitive`、`setEnvCaseInsensitive`、`deleteEnvCaseInsensitive`（复用 L12–42 既有实现）并新增 `withPrependedPathEnv(binDir, extra?)`（先清除全部大小写变体再写单一规范 `PATH`，不再像旧夹具那样双写 `PATH` + `Path`）；
  - 扩展 `IsolatedOfflineEnvOptions`（新增可选 `tempDir?: string`）与 `IsolatedOfflineEnv`（新增 `tempDir: string` 与 `cleanupAsync: () => Promise<void>`），在 `createIsolatedOfflineEnv`（L257–354）中改用 `makeRealTempDir` 创建 `ownedRoot`，默认构造并创建 `tempDir = path.join(rootDir, 'tmp')`，在应用 `options.overrides` 前大小写不敏感写入 `TEMP`、`TMP`、`TMPDIR`；若 `options.overrides` 显式覆写了非空 `TEMP`/`TMP`/`TMPDIR`，同步按 `os.tmpdir()` 平台优先级将 `iso.tempDir` 解析为该有效覆写目录（`realpathSafe`）；保持 `cleanup(): void` 同步兼容且仅删除 `ownedRoot`/`rootDir`；
  - 新增 `createIsolatedRuntimeLayout(offlineEnv, options)`，显式透传 `homeDir: offlineEnv.homeDir`、`tempDir: offlineEnv.tempDir`、`env: offlineEnv.env` 给 `createRuntimeLayout`。
- [ ] **W1-2 拆分新增三份内聚测试原语模块（严守 `tests/unit/` 零 `node:child_process` 边界）**：
  - `tests/support/test-fs.ts`（拟新增）：导出 `makeRealTempDir`、`rmTempDirSafe`（零 `node:child_process`）；
  - `tests/support/test-wait.ts`（拟新增）：导出 `TestTimeoutKind`、`TestTimeoutError`、`waitUntil`、`waitUntilValue`、`createUtf8LineSplitter`（基于 `node:string_decoder` `StringDecoder`，零 `node:child_process`）；
  - `tests/support/test-process.ts`（拟新增）：导出 `waitForChildExit`、`waitForPidExit`、`killAndWaitChild`、`killPidAndWait`、`stopDetachedSidecarByDataDir`、`runTeardown`、`StdioJsonRpcClient`、`createStdioJsonRpcClient`。
- [ ] **W1-3 补齐原语自证测试**：
  - 扩展 `tests/unit/platform/test-env-isolation.test.ts`：覆盖 `iso.tempDir` 独立创建、`TEMP`/`TMP`/`TMPDIR` 大小写归一化与去重、`overrides` 显式覆写 `TEMP`/`TMP` 时 `iso.tempDir` 与 `createIsolatedRuntimeLayout` 的有效目录归属一致性（且 `cleanup()` 不误删外部目录）、`withPrependedPathEnv` 大小写无关行为；
  - 新增 `tests/unit/platform/test-support-primitives.test.ts`（拟新增）：纯离线无子进程单测，覆盖 `makeRealTempDir`、`rmTempDirSafe`（含重试成功与超期抛 `TestTimeoutError(kind='cleanup')`）、`waitUntil`（超时必抛 `TestTimeoutError(kind='business')`）、`createUtf8LineSplitter`（逐 1 字节切分 3 字节中文 + 4 字节 Emoji 零 `\uFFFD` 与 `end` 尾帧刷新）；
  - 新增 `tests/integration/test-process-primitives.test.ts`（拟新增）：真实子进程集成测试，覆盖：① `waitForChildExit` / `killAndWaitChild` 对**正常退出（`exitCode !== null`）**、**信号退出（`signalCode !== null`）**均即时识别为已退出且绝不挂死，对无响应存活子进程有界强杀收敛，并在 `taskkill` 模拟失败/超时时降级 `child.kill('SIGKILL')` 仍成功回收；② `killPidAndWait`（`ESRCH` 收敛与超期抛 `cleanup` 超时）；③ `stopDetachedSidecarByDataDir` 四类关键场景——**(a) 窗内捕获**（`detached + unref` 子进程在 `preLockProbeMs` 内延迟获取内核锁并写 `sidecar.lock`，捕获强杀返回 `stopped`）、**(b) 窗外晚到持锁（含删目录不报锁错场景）**（设定短 `preLockProbeMs`，子进程在窗外才持锁，验证 `stopDetachedSidecarByDataDir` 直接 Fail-Closed 抛 `TestTimeoutError(kind='cleanup')` 且 `runTeardown` 跳过 Phase 2 删目录，绝不静默遗漏孤儿，并在用例收尾用已知句柄回收实验子进程）、**(c) 已持锁/已写盘但 `knownPid` 未赋值**、**(d) 确实未启动**（`lazyStartAttempted: false` 且无进程证据时零空等返回 `not_started` 并正常放行删目录）；④ `runTeardown` 两阶段契约——Phase 1 中进程 A 清理失败时仍继续清理独立进程 B，但跳过 Phase 2 `rmTempDirSafe` 并抛出 Phase 1 聚合错误；⑤ `createStdioJsonRpcClient`（1 字节跨块中文/Emoji 解码、`hasSentToolCall()` 状态追踪、异常提前退出在 `stdout end` + `close` 后拒绝 waiter、RPC 超时抛 `rpc` 超时、`timeoutSec` 与外层 RPC 超时撞车 Fail-Fast 拦截）。
- **权威实现符号 / 文件**：`tests/support/test-env.ts`（`createIsolatedOfflineEnv`、`createIsolatedRuntimeLayout`、`getEnvCaseInsensitive`、`setEnvCaseInsensitive`、`deleteEnvCaseInsensitive`、`withPrependedPathEnv`）、`tests/support/test-fs.ts`（拟新增）（`makeRealTempDir`、`rmTempDirSafe`）、`tests/support/test-wait.ts`（拟新增）（`TestTimeoutError`、`waitUntil`、`waitUntilValue`、`createUtf8LineSplitter`）、`tests/support/test-process.ts`（拟新增）（`killAndWaitChild`、`killPidAndWait`、`waitForChildExit`、`waitForPidExit`、`stopDetachedSidecarByDataDir`、`runTeardown`、`createStdioJsonRpcClient`）。
- **必改消费点（本波先验证零破坏现有全部调用方）**：`tests/unit/platform/test-env-isolation.test.ts`、`tests/unit/platform/test-support-primitives.test.ts`（拟新增）、`tests/integration/test-process-primitives.test.ts`（拟新增），并回归确认 `tests/system/gate6-rework-regressions.test.ts:371,705` 在 `bOfflineEnv.env` 带隔离 `TEMP`/`TMP`/`TMPDIR` 时仍与 `scripts/takeover-helpers.ts#prepareIsolatedChildEnv` 兼容。
- **局部快检命令**：
  ```bash
  pnpm run typecheck
  node --test tests/architecture/test-hygiene.test.ts tests/unit/platform/test-env-isolation.test.ts tests/unit/platform/test-support-primitives.test.ts tests/integration/test-process-primitives.test.ts tests/system/gate6-rework-regressions.test.ts
  ```
- **风险边界**：不得将 `node:child_process` 引入 `test-fs.ts`（拟新增）或 `test-wait.ts`（拟新增）；不得改动 `IsolatedOfflineEnv.cleanup()` 的同步返回签名；不得因自动隔离 `TEMP` 导致 `createIsolatedOfflineEnv({ rootDir })` 的既有调用方路径断言失效（在 `overrides` 显式提供 `TEMP`/`TMP` 时优先遵守 `overrides`）。

---

### Wave 2 · 全部高危 `tests/system/` 与核心公共 Harness 治本收口

- [ ] **W2-1 升级核心公共 Harness 与测试 CLI 桩（7 个文件）**：
  - `tests/support/cold-start-harness.ts`：`L23` `makeTempDir` 委托 `makeRealTempDir`；`L32–45` 保留 `killPidForce` 导出并新增/切换使用 `killPidAndWait`；`L248–345` `createMcpRpcClient` 委托 `tests/support/test-process.ts`（拟新增）的 `createStdioJsonRpcClient`（解决 `L255` `chunk.toString('utf8')` 与 `L329–343` `close()` 漏判 `signalCode` 且强杀不等待退出，保留 `setRootsResponder` / `callToolRaw` / `callTool` 契约）；
  - `tests/support/gate3-harness.ts`：`L54` `makeGate3TempDir(prefix, useRealpath = true)` 与 `L82` `setupGate3Env` 默认走 `makeRealTempDir`（保留 `useRealpath` 参数兼容）；`L59` `waitUntilCondition` 委托 `waitUntil`；`L161` 异步 `cleanup` 改用 `await rmTempDirSafe(dir)`；
  - `tests/support/v6-w2-r2-harness.ts`：`L12` `waitUntil` 委托 `test-wait.ts`（拟新增）；`L44` 改用 `makeRealTempDir`；`L204` 裸 `fs.rmSync` 改用 `await rmTempDirSafe(dir)`；
  - `tests/support/v6-w3a-r1-harness.ts`：`L16` `makeTempDir` 委托 `makeRealTempDir`；`L28` `waitUntil` 委托 `test-wait.ts`（拟新增）；
  - `tests/support/w4-rework-harness.ts`：`L17` `makeTempDir` 委托 `makeRealTempDir`；`L21` `waitUntil` 委托 `test-wait.ts`（拟新增）；
  - `tests/support/fake-acp-worker.ts`：`L147` `callInjectedPeerMcp` 改用内置 `node:string_decoder` `StringDecoder('utf8')` 并在 `end` 刷新（严格保持该 CLI 桩仅依赖 `node:*`，不引入 workspace 包）；
  - `tests/support/in-process-child.ts`：`L69` `stdin.on('data')` 改用 `createUtf8LineSplitter`（或 `StringDecoder('utf8')`）。
- [ ] **W2-2 全量治本 9 个高危系统测试文件**：
  - `tests/system/gate0-bundle-smoke.test.ts`：① `L31` UTF-8 跨块解码与 `L74–88` `close()` 切至共享 `createStdioJsonRpcClient`；② **修复 `L208–216` 二次拉起 `run-sidecar.mjs`（`dup`）无界退出等待**——纳入外层句柄跟踪并改用有界 `waitForChildExit(dup, timeoutMs, { kind: 'business' })`（若 `dup` 意外成为常驻服务实例，有界失败并在 `finally` 中经 `killAndWaitChild(dup)` 回收，绝不永久阻塞）；③ `L92–99`、`L238–241`、`L307–309`（Test 1 & Test 3）将 `killPidBestEffort` + 盲睡 `150ms` 替换为 `runTeardown`（Phase 1：`killAndWaitChild(mcpChild)` + `killAndWaitChild(dupChild)` + `stopDetachedSidecarByDataDir(pluginDataDir, { knownPid: sidecarPid, lazyStartAttempted: rpc.hasSentToolCall() })`，闭合懒启预持锁与未赋值 PID 窗口；Phase 2：`rmTempDirSafe`）；④ `L102`/`L246`/`L262` 改用 `makeRealTempDir`、`L257` 改用 `rmTempDirSafe`；`L137`/`L279` 自动享有 `TEMP`/`TMP`/`TMPDIR` 隔离；
  - `tests/system/gate1-crash-and-bundle.test.ts`：删除本地 `L25–208` 重复 helper 改用共享原语（补齐 `L76` `taskkill` `windowsHide: true`、修复 `L94–127` 超时静默返回与 `L159` UTF-8 解码）；`L229–247` 改用 `createIsolatedRuntimeLayout` 对齐父子临时目录；`L293–302` 强杀 `proc1` 前改用诚实 `waitUntil` **硬断言进入 `running`**；`L305–309` 改用 `killAndWaitChild(proc1)`（带 `signalCode` 守护与有限超时）；`L357–360` 针对 `packages/sidecar/src/entry.ts:339-340` 后台异步补发 `flushPendingWakes()`，改用 `waitUntil` 等待 `readDoneSignal(layout.signalsDir, runId)?.status === 'unknown'` 与 `waitId` 的 `standby`；`L483` 自动隔离 `TEMP`/`TMP`/`TMPDIR`；`L552`/`L556` 将 `overseer_wait(timeoutSec: 10)` 外层 RPC 超时由 `10_000ms` 调整为 `20_000ms`（消除业务/RPC 撞车）；`L448–451`（Test 1）与 `L593–597`（Test 2）改用两阶段 `runTeardown`（Test 2 Phase 1 调用 `killAndWaitChild(mcpChild)` + `stopDetachedSidecarByDataDir(pluginDataDir, { knownPid: sidecarPid, lazyStartAttempted: rpc.hasSentToolCall() })`，覆盖首 `dispatch` 失败与预持锁窗口）；
  - `tests/system/gate2-bundle-acp.test.ts`：`L24`/`L28–41`/`L97`/`L155–169`/`L493–499` 全部切至共享原语（移除盲睡 `300ms` 与吞错 `rmSync`），并通过 `runTeardown` 在 Phase 1 执行 `killAndWaitChild(mcpChild)` + `stopDetachedSidecarByDataDir(pluginDataDir, { knownPid: sidecarPid, lazyStartAttempted: rpc.hasSentToolCall() })`（专门闭合 `L250–269` 首次派发失败时 `detached + unref` Sidecar 已启动但尚未持锁/未赋值 `sidecarPid` 的孤儿窗口），Phase 1 全绿后再执行 Phase 2 `rmTempDirSafe(bundleRoot)`；`L207–218` 与 `L382` 对齐 `offlineEnv.tempDir`（确保 `wtDir = path.join(offlineEnv.tempDir, 'agy-overseer-next-worktrees')`）；`L433–440` 静默 `while (Date.now() < runningDeadline)` 改用诚实 `waitUntil` 硬断言进入 `running`；`L274`/`L321`/`L368`/`L407`/`L455` 的 `timeoutSec: 15` 统一确保外层 RPC 超时 `>= 25_000ms`；
  - `tests/system/gate3-peer-mcp-and-bundle.test.ts`：`L36`、`L40–69`、`L86–154` 切至共享原语（说明：该文件 `L95` 已采用 `Buffer.concat` 按 `0x0a` 切分，无 UTF-8 损坏，但仍须统一 `close()` 强杀等待并消除 `L40–60` 强杀不等待 `exit`/`close` 与 `L63–69` 吞错删除）；`L212` 自动隔离 `TEMP`/`TMP`/`TMPDIR`；`L342–364` Test 1 轮询 `parentRun?.status === 'completed'` 改用诚实 `waitUntil`；`L375–378` 移除 `L377` 盲睡 `150ms` 改用 `runTeardown`；**修复 `L388–390` Test 2 顺序缺陷**——先建 `offlineEnv2 = createIsolatedOfflineEnv({ rootDir: root })`，再用 `createIsolatedRuntimeLayout(offlineEnv2, { profile: 'next', rootDir: REPO_ROOT, pluginDataDir: dataDir })` 对齐内存 Sidecar 的 `signalsDir`/`worktreesDir`；`L606–609` 改用 `runTeardown`；
  - `tests/system/gate5-bundle-11files.test.ts`：`L48` `buf += chunk.toString('utf8')`（直接威胁 `L285` 整份 `board.html` 中文字符相等断言）与 `L91–105` `close()` 切至共享 `createStdioJsonRpcClient`；`L111` 改用 `makeRealTempDir`；`L247` 自动隔离 `TEMP`/`TMP`/`TMPDIR`；`L315–325` 移除 `SIGTERM` + `L319` 盲睡 `150ms`，改用 `runTeardown`（Phase 1：`killAndWaitChild(mcpChild)` + `stopDetachedSidecarByDataDir(pluginDataDir, { knownPid: sidecarPid, lazyStartAttempted: rpc.hasSentToolCall() })`，在 `resources/read` 阶段失败时 `hasSentToolCall() === false` 零空等放行，在 `overseer_open_board` 阶段失败时自动启用有界预持锁探测；Phase 2：`rmTempDirSafe(tmpRoot)`）；
  - `tests/system/cross-repo-cold-start.test.ts`：`L78–91` 对齐 `offlineEnv.tempDir`；`L216`/`L248`/`L305`（原 `timeoutSec: 25` 与默认 `25_000ms` 精确撞车）/`L358`/`L401`/`L470`/`L490`/`L511` 全部对齐 RPC 超时余量（`timeoutSec * 1000 + 10_000`）；`L528–535` 移除盲睡 `250ms` 与吞错 `rmSync`，改用 `runTeardown`（Phase 1：`stopDetachedSidecarByDataDir(pluginDataDir, { knownPid: sidecarPid, lazyStartAttempted: rpc.hasSentToolCall() || headlessRpcSentToolCall })` 覆盖首调失败与预持锁窗口；Phase 2：`rmTempDirSafe(coldRoot)`）；
  - `tests/system/gate6-release-and-takeover.test.ts`：**补齐第 6 处系统测试 UTF-8 流式 RPC 客户端**（`L117` `partial += chunk.toString('utf8')` 与 `L171–186` `close()` 切至共享 `createStdioJsonRpcClient`）；修复 `L556–559` `overseer_wait(timeoutSec: 15)` 与 `L139` 默认 `15_000ms` RPC 超时精确撞车；`L466–475` 与 `L696–710` 对齐 `offlineEnv.tempDir` 与两阶段 `runTeardown`（Phase 1 先优雅 `drainAndStopSidecar` 再以 `stopDetachedSidecarByDataDir(targetDataDir, { lazyStartAttempted: oldRpc.hasSentToolCall() })` 兜底强杀停稳，Phase 2 执行 `rmTempDirSafe(rehearsalRoot)`）；
  - `tests/system/local-install.test.ts`：**修复 `L85–125`、`L436`、`L497`、`L512–515` 互斥锁辅助子进程启动失败泄漏与 `stop()` 挂死缺口**——① 在启动等待 `LOCK_HELD` 阶段若发生超时或异常，必须在辅助函数自身 `catch` 中立即调用 `await killAndWaitChild(child)` 有界回收已创建子进程后再向上抛出（绝不把无句柄的常驻子进程泄漏给外层 `finally`）；② 正常取得 `LOCK_HELD` 时继续保留原有互斥验证，并在 `stop()` 中同时校验 `child.exitCode !== null || child.signalCode !== null`（正常退出与信号退出均立即识别为已退出），发送 `'stop\n'` 后执行有界 `waitForChildExit` 并超时升级 `killAndWaitChild(child)`；
  - `tests/system/local-install-swap-and-archive.test.ts`：**修复 `L545–552` 仅判 `child.exitCode === null` 且无界 `once('exit')` 的挂死缺口**——`finally` 改用两阶段 `runTeardown`：Phase 1 以 `child.exitCode === null && child.signalCode === null` 守护，发送 `'STOP\n'` 后有界等待并超时升级 `killAndWaitChild(child)`，Phase 2 执行 `rmTempDirSafe(root)`（同期为 `L421–440` `waitForLine` 补齐有界超时）。（`tests/system/gate6-rework-regressions.test.ts`、`gate6-r3-regressions.test.ts`、`local-install-rework.test.ts`、`step0-replica-audit-and-live.test.ts` 经核查无上述缺陷，不作无谓改动。）
- **权威实现符号 / 文件**：复用 Wave 1 四份 `tests/support/test-*.ts` 原语（其中 `test-fs.ts`（拟新增）、`test-wait.ts`（拟新增）、`test-process.ts`（拟新增））；维持各 harness 原有导出名称不变。
- **必改消费点**：上述 7 个 `tests/support/` 文件 + 9 个 `tests/system/` 文件（合计覆盖全部 6 处系统测试 `chunk.toString('utf8')` RPC 解码点：`gate0:31`、`gate1:159`、`gate2:97`、`gate5:48`、`gate6-release-and-takeover:117`、`cold-start-harness:255`，全部 6 个懒启系统测试入口及全部 2 处 `local-install*` 无界退出等待）。
- **局部快检命令**（显式命中本波全部 9 个系统测试与全部 7 个被改 `tests/support/` 文件的真实消费点）：
  ```bash
  pnpm run typecheck
  node --test --test-concurrency=2 tests/system/gate0-bundle-smoke.test.ts tests/system/gate1-crash-and-bundle.test.ts tests/system/gate2-bundle-acp.test.ts tests/system/gate3-peer-mcp-and-bundle.test.ts tests/system/gate5-bundle-11files.test.ts tests/system/cross-repo-cold-start.test.ts tests/system/gate6-release-and-takeover.test.ts tests/system/local-install.test.ts tests/system/local-install-swap-and-archive.test.ts
  node --test --test-concurrency=2 tests/integration/gate3-rework-regressions.test.ts tests/integration/gate3-r2-regressions.test.ts tests/integration/gate3-r3-regressions.test.ts tests/integration/v6-w2-r2-regressions.test.ts tests/integration/v6-w2-r3-regressions.test.ts tests/integration/v6-w3a-r1-guards.test.ts tests/integration/v6-w3a-r1-regressions.test.ts tests/integration/w4-rework-p1-1-to-3.test.ts tests/integration/w4-rework-p1-4-to-p2-9.test.ts tests/integration/wave2-3-drivers-hardening.test.ts tests/unit/drivers/wave4-transport-and-diagnostics.test.ts
  ```
- **风险边界**：`gate2-bundle-acp.test.ts:382` 显式检查 `<tempDir>/agy-overseer-next-worktrees`，切换 `offlineEnv.tempDir` 时必须同步指向同一路径；全部 6 个懒启系统测试入口（`gate0`/`gate1`/`gate2`/`gate5`/`gate6-release-and-takeover`/`cross-repo-cold-start`）在 `runTeardown` 中必须严格遵守「Phase 1 独立进程/含预持锁探测窗的 detached Sidecar 互不阻断地停稳（`lazyStartAttempted: true` 探测期满仍未见 PID/锁则默认 Fail-Closed 抛 `cleanup` 错误）→ 仅当 Phase 1 全绿时才执行 Phase 2 `rmTempDirSafe`」；`local-install*` 在启动超时、信号退出或无响应存活子进程下均须有界回收不泄漏不挂死；`fake-acp-worker.ts` 必须保持零 workspace 依赖，确保仓外零 `node_modules` 静包测试可独立启动。

---

### Wave 3 · 高危集成测试与规范缺口定点收口

> **高危集成测试入选判据（基于真实竞态/隔离/挂死根因，拒绝按裸调用计数盲扫）**：
> - **判据 A（并发 `TEMP` 隔离漏口）**：调用 `createRuntimeLayout(...)` 或 Worker 内 `startSidecar(...)` 却未显式传入隔离 `tempDir`（在分支 A 未改 `layout.ts:226` 下会共享宿主 `os.tmpdir()/agy-overseer-next-{signals,worktrees}`，关停时 `packages/sidecar/src/case-engine.ts:742` 经 `packages/platform/src/signals.ts:200-241` 按过期/超量策略执行 `signals.prune()`，在共享目录触发超量或过期阈值时可能删掉他测 `.done` 信号并造成目录串台）；
> - **判据 B（静默超时 / 无限等待 / 屏障挂死）**：含真正缺少后置断言的静默超时 `while` 循环、无超时上限的无限轮询，或异常路径未释放屏障导致 `finally` 永久挂起（已有紧随其后硬断言的有界轮询不按本条扩大改动）；
> - **判据 C（真实子进程强杀清理 / stdout 排空与流式 UTF-8 缺口）**：在 `tests/integration/` 中 `spawn` 真实 OS 子进程且强杀/退出清理未守 `signalCode`、缺 `finally` 等待或在 `exit` 早于 `stdout` 排空时读回包，或存在逐块 `chunk.toString('utf8')` 行解析。
> - **排除说明**：纯内存/FakeDriver 且 `waitUntil` 已诚实抛错的用例（如 `debt-audit-r2-regressions.test.ts`、`worker-communication-hardening.test.ts`、`wave2-3-drivers-hardening.test.ts` 等；后者已通过 Wave 2 的 `in-process-child.ts` 自动获得 UTF-8 流式保护）本波不盲扫，留待日后触达即迁。

- [ ] **W3-1 `tests/integration/capability-aware-images.test.ts` 剩余 2 处缺口收口**：
  - `L47` 本地 `makeTempDir` 改用 `makeRealTempDir`；
  - `L658` 第 3 处 `new SidecarService({ engine, store, drivers })` 补注 `probeWorkspaceFn: stubNonGitProbeWorkspace`（与 `L176`/`L412` 一致，消除并发回归下重复拉起真实 `git.exe` 的抖动）；
  - `L51` 本地 `waitUntil` 与 `L274`/`L499`/`L575`/`L742` 清理统一复用 `test-wait.ts`（拟新增）与 `rmTempDirSafe`。
- [ ] **W3-2 全仓 `tests/` 全部 6 处环境变量大小写敏感读收口**：
  - `tests/integration/gate2-r3-regressions.test.ts:76`、`tests/integration/gate2-rework-regressions.test.ts:60`、`tests/integration/gate2-sidecar-drivers.test.ts:46`：三处本地 `withPrependedPath` 全部改用 `tests/support/test-env.ts#withPrependedPathEnv`（消除仅查 `PATH`/`Path` 及双写重复键问题）；
  - `tests/integration/w2a-rework-regressions.test.ts:363` 与 `tests/integration/w4a-codex-gpt.test.ts:111`：改用 `getEnvCaseInsensitive(process.env, 'PATH')`（并在 `w2a-rework-regressions.test.ts` 中通过 `setEnvCaseInsensitive` 构造子进程 env，避免 `...process.env` 与 `PATH` 键大小写碰撞）；
  - `tests/support/fake-hermes-acp.ts:52`：内联零依赖 `getEnvCi(key)`（严格维持 CLI 桩仅依赖 `node:*`）读取 `USERPROFILE`（及同块 `HOME`/`HERMES_HOME`/`PLUGIN_DATA` 等键），避免 Windows `UserProfile` 大小写变体漏读。
- [ ] **W3-3 Top 12 高危集成测试定点治理（严格按判据 A / B / C 命中清单）**：
  1. `tests/integration/gate0-workspace.test.ts`（A+B+C）：① `L69`/`L322`/`L328`/`L368`/`L405` 补齐隔离 `tempDir`；② **修复 `L176–253` 双 Worker 并发单飞测试**——Worker 启动改用隔离环境与显式 `createRuntimeLayout({ ..., tempDir: workerData.tempDir, homeDir: workerData.homeDir })` 传入 `startSidecar({ layout, onExisting: 'reuse' })`，隔离关停时经 `packages/sidecar/src/case-engine.ts:742`（`packages/platform/src/signals.ts:200-241` 过期/超量策略）执行的宿主 `signalsDir` 清理；同时给 `L176` `Atomics.wait` 加有限超时/中止标志，在 `finally`（`L244–253`）**始终先释放屏障**再给每个 Worker 设有限退出等待并降级 `w.terminate()`，确保正常竞争保持单实例复用（`owners=1, reusers=1`）而屏障超时时有界失败、绝不永久挂死且在 Worker 全退后再删隔离目录；③ `L438` `chunk.toString('utf8')` 切至 `createUtf8LineSplitter`，`makeTempDir`/`rmSync` 切至共享原语（说明：`L457` 后已有 `L460` 硬断言，不属于静默超时）；
  2. `tests/integration/gate1-sidecar-mcp.test.ts`（B）：① 为 `L709` `await probeEnteredPromise` 补齐有界超时失败（防前置请求异常未进探测导致测试永久挂起）；② 修复 `L728–744` 真正缺少后置断言的静默超时循环 `L730`，改用诚实 `waitUntil` **同时保留请求已入账前提 `Boolean(sidecar.store?.queryRequest('req-disconnect-race'))` 与活动计数归零 `counts.activeRuns === 0 && counts.inFlightTasks === 0`**（明确区分「尚未入账」与「已入账且停稳」，杜绝派发异常丢失时因计数初始为 0 而假绿进入 `/v1/admin/reload` 返回 202）；同步收口 `L16` `makeTempDir` 与清理（说明：`L412`/`L465`/`L500` 均紧接后置硬断言 `L417`/`L469`/`L503`，不扩大无收益改动）；
  3. `tests/integration/gate1-w1b-regressions.test.ts`（B）：同时修复两处停止前置等待——`L141` 静默超时循环**与 `L173–175` 第二次派发的无期限 `while (... !== 'running')` 无限轮询**，统一改用有界诚实 `waitUntil`（确保任一 Run 启动失败均诚实抛出并进入 `finally`，同时严格保留第二次停止 `stopMs: 50` 的 `WRITE_UNCERTAIN` + `query(request)` 恢复语义，并将 `L196` 盲睡 `260ms` 改为有界状态等待）；
  4. `tests/integration/gate2-sidecar-drivers.test.ts`（B + Env）：`L362` 等待进入 `running` 的静默 `while` 改用诚实 `waitUntil`（并配合 W3-2 的 `L46` 大小写修复）；
  5. `tests/integration/gate3-collaboration-kernel.test.ts`（A）：`L744` `createRuntimeLayout` 补齐隔离 `tempDir: path.join(root, 'tmp')` 与 `rmTempDirSafe`；
  6. `tests/integration/wave1-runtime-resilience.test.ts`（A）：`L245` `createRuntimeLayout` 补齐隔离 `tempDir: path.join(dir, 'tmp')` 与 `rmTempDirSafe`；
  7. `tests/integration/v5-compat-and-legacy-guard.test.ts`（A）：`L312`、`L497` 改用 `createIsolatedRuntimeLayout(iso, ...)` 对齐 `tempDir`/`homeDir`；
  8. `tests/integration/v5-legacy-v43-migration.test.ts`（A）：`L328` 改用 `createIsolatedRuntimeLayout(iso, ...)`；
  9. `tests/integration/v5-r1-guards-and-routing.test.ts`（A）：`L114`、`L266`、`L460` 三处改用 `createIsolatedRuntimeLayout(iso, ...)`；
  10. `tests/integration/v5-r4-final-fixes.test.ts`（A）：`L145` 改用 `createIsolatedRuntimeLayout(iso, ...)`；
  11. `tests/integration/w1a-platform-process.test.ts`（C）：`L48`/`L77`/`L104` 兜底清理改用 `killAndWaitChild`（依靠其在受限 Windows 环境下 `taskkill` 失败/超时时自动降级 `child.kill('SIGKILL')` 保留真实回收能力，且对已退出进程绝不重复强杀）、`L129` 裸 `rmSync` 改用 `rmTempDirSafe`（严格保留被测 `createProcessTreeController` 自身输入、原始风险报告与断言语义不变）；
  12. `tests/integration/wave3-stdio-cli-rework.test.ts`（C）：`L56–104` 对真实 `bin.ts --mode=peer` 子进程改为等待 `child` `'close'`（确保 `stdout` 排空收齐尾帧后再拼接解析 `outChunks`，避免 `L87` `exit` 先于尾帧到达造成误报），并补齐 `finally` 中 `killAndWaitChild(child)` 兜底，`L84` 超时不再裸调 `child.kill()` 即抛出。
- **权威实现符号 / 文件**：复用 Wave 1 导出的 `withPrependedPathEnv`、`getEnvCaseInsensitive`、`setEnvCaseInsensitive`、`createIsolatedRuntimeLayout`、`makeRealTempDir`、`rmTempDirSafe`、`waitUntil`、`createUtf8LineSplitter`、`killAndWaitChild`。
- **必改消费点**：上述 `capability-aware-images.test.ts`（1）+ 其余 4 处环境变量文件与 `fake-hermes-acp.ts`（5）+ Top 12 高危集成测试（12，其中 `gate2-sidecar-drivers.test.ts` 与环境变量项重合，净涉及 17 个文件）。
- **局部快检命令**：
  ```bash
  pnpm run typecheck
  node --test --test-concurrency=2 tests/integration/capability-aware-images.test.ts tests/integration/gate0-workspace.test.ts tests/integration/gate1-sidecar-mcp.test.ts tests/integration/gate1-w1b-regressions.test.ts tests/integration/gate2-sidecar-drivers.test.ts tests/integration/gate2-r3-regressions.test.ts tests/integration/gate2-rework-regressions.test.ts tests/integration/gate3-collaboration-kernel.test.ts tests/integration/wave1-runtime-resilience.test.ts tests/integration/v5-compat-and-legacy-guard.test.ts tests/integration/v5-legacy-v43-migration.test.ts tests/integration/v5-r1-guards-and-routing.test.ts tests/integration/v5-r4-final-fixes.test.ts tests/integration/w1a-platform-process.test.ts tests/integration/w2a-rework-regressions.test.ts tests/integration/w4a-codex-gpt.test.ts tests/integration/w4a-hermes-acp.test.ts tests/integration/wave3-stdio-cli-rework.test.ts
  ```
- **风险边界**：`v5-r1-guards-and-routing.test.ts:114` 使用 `profile: 'release'` 测试 `sidecar-lock.sqlite` 排他锁，切换 `createIsolatedRuntimeLayout(iso, { profile: 'release', ... })` 后必须保持 `pluginDataDir: dataDir` 与 `lockPath` 路径语义完全一致；`w1a-platform-process.test.ts` 仅加固 `finally` 兜底清理，不得改变被测 `createProcessTreeController` 的输入与断言。

---

### Wave 4 · CI / Release 挂死护栏与全量收口验证

- [ ] **W4-1 `.github/workflows/ci.yml` 补齐 `timeout-minutes` 护栏**：
  - `windows` Job 增加作业级 `timeout-minutes: 30`，并在 `Run full offline test suite`（`pnpm run test:all`）步骤增加步骤级 `timeout-minutes: 20`；
  - `ubuntu-check` Job 增加作业级 `timeout-minutes: 15`；
  - 严禁修改 `ci workspace 中文` 检出目录、严禁提前注入中文空格 `TEMP`/`TMP`/`USERPROFILE` 环境变量。
- [ ] **W4-2 `.github/workflows/release.yml` 补齐 `timeout-minutes` 护栏**：
  - `release` Job 增加作业级 `timeout-minutes: 30`，并在 `Run full offline test suite`（`pnpm run test:all`）步骤增加步骤级 `timeout-minutes: 20`；
  - 保持默认 ASCII 检出路径、`concurrency.cancel-in-progress: false` 与发布上传步骤原样不变。
- [ ] **W4-3 全仓零生产改动复核与全量离线回归验证**：
  - 执行 `git diff --name-only next...HEAD` 核验变更严格限定于 `tests/`、`.github/workflows/` 与规划文档，**零触碰** `packages/*`、`scripts/*`、`plugin/*`、`package.json`；
  - 连续执行全量门禁与重复并发稳定性回归（见下方验收标准）。
- **权威实现符号 / 文件**：`.github/workflows/ci.yml`（`jobs.windows.timeout-minutes`、`jobs.windows.steps[Run full offline test suite].timeout-minutes`、`jobs.ubuntu-check.timeout-minutes`）、`.github/workflows/release.yml`（`jobs.release.timeout-minutes`、`jobs.release.steps[Run full offline test suite].timeout-minutes`）。
- **必改消费点**：`.github/workflows/ci.yml`、`.github/workflows/release.yml`。
- **局部快检命令**：
  ```bash
  pnpm run test:spec
  pnpm run verify
  pnpm run test:all
  ```
- **风险边界**：超时阈值须保留足够冷启动与并发余量（`test:all` 步骤 20 min / 整 Job 30 min），防止偶发 Runner I/O 波动导致正常构建被误杀，同时将挂死风险由 360 min 硬封顶至 20/30 min。

## 验收标准

### 自动验证

1. **文档与架构守卫全绿**：
   - `pnpm run test:spec` 0 失败；
   - `pnpm run typecheck`、`pnpm run version:check`、`pnpm run verify` 0 失败；
   - `tests/architecture/test-hygiene.test.ts` 与 `tests/architecture/layers.test.ts` 0 违规（确认 `tests/unit/` 仍零 `node:child_process` 导入）。
2. **全量离线测试稳定全绿**：
   - `pnpm run test:all` 连续运行 **2 轮**均 0 失败、0 跳过新增退化；
   - Wave 1 扩展/新增的 3 组原语自证测试（`test-env-isolation.test.ts`、`test-support-primitives.test.ts`（拟新增）、`test-process-primitives.test.ts`（拟新增））全部通过，覆盖：
     - 1 字节切分的 3 字节中文 + 4 字节 Emoji 跨 chunk 解码零 `\uFFFD`；
     - `waitUntil` 超期必抛 `TestTimeoutError(kind='business')`；
     - RPC 超期必抛 `TestTimeoutError(kind='rpc')`，且 `timeoutSec * 1000 >= rpcTimeoutMs` 立即 Fail-Fast；
     - `waitForChildExit` / `killAndWaitChild` / `killPidAndWait` / `rmTempDirSafe` 正确识别正常退出（`exitCode`）与信号退出（`signalCode`）并对无响应进程有界强杀（Windows `taskkill` 失败/超时自动降级 `child.kill('SIGKILL')` 兜底回收），超期必抛 `TestTimeoutError(kind='cleanup')`；`stopDetachedSidecarByDataDir` 明确区分并覆盖「窗内捕获（`stopped`）」「窗外晚到持锁（含删目录不报锁错场景下默认 Fail-Closed 抛 `cleanup` 错误并阻止 Phase 2 删目录）」「已写盘/持锁但未赋值 PID」与「确实未启动（`lazyStartAttempted: false` 零空等返回 `not_started` 并放行清理）」四类场景，并应用于 Wave 2 全部 6 个懒启系统测试入口；`runTeardown` 在 Phase 1 独立进程清理互不阻断且 Phase 1 失败时跳过 Phase 2 删目录；
     - `createIsolatedOfflineEnv`（含 `overrides.TEMP/TMP` 有效目录归属对齐）+ `createIsolatedRuntimeLayout` 使父子进程及 `gate0-workspace.test.ts` 双 Worker 场景的 `signalsDir`/`worktreesDir` 均落在独立 `iso.tempDir` 内（关停过期/超量 `signals.prune()` 零干扰宿主 `%TEMP%`），且双 Worker 屏障超时与 `gate0-bundle-smoke.test.ts:208–216` 二次拉起均做到有界失败不挂死。
3. **零生产契约改动硬校验**：
   - `git diff --name-only next...HEAD -- packages scripts plugin package.json` 输出为空。

### 人工 / 可观察确认

1. **隔离与解码源码巡检**：确认全部 6 处系统测试 UTF-8 流式 RPC 解码（`gate0:31`、`gate1:159`、`gate2:97`、`gate5:48`、`gate6-release-and-takeover:117`、`cold-start-harness:255`）及 `fake-acp-worker.ts:147`、`in-process-child.ts:69` 均已切至 `StringDecoder('utf8')`，且不再存在 `chunk.toString('utf8')` 逐块累积 JSON 行；确认 `gate3-peer-mcp-and-bundle.test.ts:388–390` 先构造隔离环境再构造对齐 `layout`。
2. **清理与孤儿进程观察**：`pnpm run test:all` 结束后检查本机进程列表无遗留 `run-mcp.mjs` / `run-sidecar.mjs` / `fake-acp-worker.ts` 孤儿 Node 进程，且系统 `%TEMP%` 中未因测试写入 `agy-overseer-next-signals` / `agy-overseer-next-worktrees` 串台残留。
3. **Workflow YAML 审阅**：人工确认 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 仅新增 `timeout-minutes` 护栏，未误改触发条件、权限、检出路径、缓存键或发布资产上传逻辑。
4. **收口清理顺序（审批开工并通过全部验收后）**：按 `AGENTS.md` Tier 2 规则，先确认无须变更活体 Spec（本分支不涉生产契约；若需留档测试底座决策，仅择要补记），核对并清理 `docs/inbox.md` L21 中已清偿部分（保留分支 B 的 Unicode `TEMP`/Junction/8.3 回归项直至分支 B 完工），再通过独立收尾提交 `git rm` 本计划与施工期配对 notes。

### 交接至分支 B（`plan/win-fs-path-hardening`）的前置条件

分支 B 立项施工前，必须同时满足以下全部前置条件：

1. **分支 A 全部 4 波已通过自动验证与人工确认并合入 `next`**，且 `packages/*`、`scripts/*`、`plugin/*`、`package.json` 在分支 A 全程零改动。
2. **测试跨进程隔离成立**：所有系统测试与纳入的集成测试的父子进程均指向各自独立的 `iso.tempDir`，不再并发共用宿主 `os.tmpdir()/agy-overseer-next-{signals,worktrees}`。
3. **失败信号诚实可分诊**：业务超时（`business`）、外层 RPC 超时（`rpc`）与强杀/删目录清理超时（`cleanup`）具备清晰错误类型区分，强杀前状态前置断言与重启异步 `.done` 等待不再产生假绿或随机竞态。
4. **CI 挂死护栏已就位且尚未注入中文空格 `TEMP` 门禁**：`ci.yml` 与 `release.yml` 已有 `timeout-minutes` 保护，分支 B 可在修复 `packages/platform/src/layout.ts`、`workspace.ts`、`fs-atomic.ts`（拟新增）等生产根因后的末尾批次，安全开启 Windows CI 中文空格 `TEMP`/`TMP` 与真实 Junction / 8.3 短路径回归。
