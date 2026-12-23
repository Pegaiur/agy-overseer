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

## 债务记录（文件#符号 + 偿还条件）

- `scripts/build.ts#buildAll`：本机实测运行环境为 **Node.js `v22.22.3`**（pnpm `11.28.5`，Windows）；静态产物使用 `esbuild` `target: 'node22'`、`format: 'esm'`、外部仅 `node:*`（`run-mcp.mjs` `32.1 KiB` / `32,901 B`、`run-sidecar.mjs` `32.0 KiB` / `32,802 B`、`dist/board.html` `429.3 KiB` / `439,631 B`），按语法与 API 兼容终端用户基线 Node `>=22.13.0`（无依赖 `22.14+` 专有运行期 API），但尚未在 `22.13.x` 实机验证。**偿还条件**：在 Node `22.13.x` 环境或 CI 矩阵实跑仓外零 `node_modules` 冒烟测试后清偿。
- `packages/mcp/src/entry.ts#createMcpServer`：Wave 0 仅实现真实 stdio `initialize` / `ping` / `tools/list` 及用于 Gate 0 懒启验真的最小 `tools/call`（`overseer_query` / `overseer_workers`）；其余工具业务逻辑与完整协议待 Wave 1–Wave 5 逐波接入。**偿还条件**：Wave 5 补齐 10 工具完整 MCP Server 后清偿。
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
