# runtime-packaging — 运行时布局、7 包隔离与 13 文件纯静态打包契约

> 覆盖域：`PLUGIN_IDENTITY` 双 profile 物理隔离、精确 7 包扁平单向 DAG、TS 配置三分层、`RuntimeLayout`、双入口零自启、`@ovsr/ui` React 19 最小渲染层与无环浏览器隔离、13 文件纯静态单层插件包原子装配与 `metafile` / AST / `vm.Script` 门禁。

## 边界红线

1. **并行零干扰红线**：
   - `next` profile 物理独立于现役 `agy-overseer` 插件，固定使用 `agy-overseer-next` 插件名、`overseer-next` MCP Server 标识、`ui://agy-overseer-next/board.html` 资源 URI 与 `%TEMP%\agy-overseer-next-worktrees` 工作树目录。
   - `packages/platform/src/layout.ts#assertIsolatedNextDataDir` 在 `profile === 'next'` 时强校验 `PLUGIN_DATA`、`worktreesDir`、`signalsDir` 绝不指向现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`、现役数据目录、`~/.codex` 或 `~/.hermes`（未显式传入 `options.homeDir`/`options.tempDir` 时双检 `options.env` 与真实宿主 `os.homedir()`/`os.tmpdir()`），命中即以 `ContractError(INVALID_ARGUMENT)` Fail-Closed 阻断；`scripts/live.ts` 强制仅允许 `--profile=next` 且工作树限定于 `%TEMP%\agy-overseer-next-worktrees`，`scripts/takeover-rehearsal.ts` 仅允许在显式隔离目录内演练。
2. **精确 7 包扁平单向 DAG 与纯浏览器 UI 硬隔离**：
   - `packages/` 仅允许 `protocol`、`platform`、`store`、`drivers`、`sidecar`、`mcp`、`ui` 7 个扁平子包，禁止嵌套子包目录；全部声明 `private: true`、`type: "module"`、`workspace:*` 互连且 `exports` 直指 `./src/*.ts`。
   - `@ovsr/protocol` 严禁 `node:*`、DOM 或任何第三方依赖；`@ovsr/protocol/ui` 可达闭包零 `tools.ts`、零主持工具名。
   - `@ovsr/platform` 仅依赖 `@ovsr/protocol` 与 `node:*`，严禁反向依赖 `store`/`drivers`/`sidecar`，且包内源码由 `tests/architecture/layers.test.ts#validatePlatformAcyclic` 自动校验有向无环（零内部依赖叶模块 `path-lexical.ts`/`env.ts`/`fs-atomic.ts` 零同包导入、零 `node:sqlite`）；驱动探活须经外部 `DoctorProbe` 注入。
   - `@ovsr/store` 仅依赖 `@ovsr/protocol`、`@ovsr/platform` 与 `node:*`（`node:sqlite` 严禁顶层静态导入或同步 `require`/`createRequire`，仅允许动态 `await import('node:sqlite')`）。
   - `@ovsr/mcp` 仅依赖 `protocol`（含 `./tools`）、`platform`（含 `./ipc`）与 `node:*`，物理封死 `store`/`drivers`/`sidecar`/`ui`，严禁任何形式引用 `node:sqlite`。
   - `@ovsr/ui` 仅依赖 `@ovsr/protocol/ui`、`@modelcontextprotocol/ext-apps`（含 `/app-with-deps`）、`react`、`react-dom` 与 `zod`，`packages/ui/tsconfig.json` 保持 `types: []` 零 `@types/node`。
   - `@ovsr/ui` 内部模块（纯 `.ts` 状态/控制器/生命周期/Markdown AST + React 19 `.tsx` 双形态组件）+ `boot` 依赖严格无环，严禁 `node:*`、`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`dangerouslySetInnerHTML` 与 5 个主持工具令牌；非 `UI_ENTRY_FILES` 严禁创建 `setInterval` 或查找 `#overseer-root`；`board.css` 保留 `.ov-case-waiting`/`.ov-case-occupancy`/`.ov-case-post-list` 与 460px 容器查询，严禁 `.ov-salon-`。
3. **双入口零自启与零正则 Hack 静态包装配**：
   - 服务端双包将纯库逻辑（`src/entry.ts`）与 CLI 自启（`src/bin.ts`）物理拆离；UI 包将纯 `.ts` 零副作用逻辑导出面（`src/index.ts`）、React 19 挂载入口（`src/react-mount.tsx#mountReactBoard`）与浏览器自动挂载（`src/boot.ts`）物理拆离，导入纯库入口严格零副作用。
   - `scripts/build.ts` 入口首步执行 `checkVersionSync`，直打 `bin.ts`/`boot.ts`；在同卷暂存目录原子装配精确 13 文件单层静态包（零符号链接、零禁用路径、核验白名单精确相等后再 `renameSync` 切换，失败自动恢复旧目录）。
4. **运行期零 `node_modules`、体积与诊断守卫**：
   - `runtime/run-mcp.mjs` 与 `runtime/run-sidecar.mjs` 均 `0 < bytes < 16 MiB`，外部仅 `node:*`，在仓外无 `node_modules` 目录由 Node.js `>=22.13.0` 直启；双入口支持 `--plugin-root=` 与 `--plugin-data=`，必含 `PLATFORM_UNSUPPORTED`/`WORKER_CONTEXT`/`NODE_UNSUPPORTED`/`SQLITE_UNAVAILABLE` 启动诊断标识，严禁 `repo-root.json`/`DEV_LOCATOR_MISSING`。
   - `dist/board.html` 使用 `esbuild` 浏览器 IIFE 内联单 `<style>` 与单 `<script>`，体积 `< 10 MiB`、前 1024 B 声明 UTF-8、含 `#overseer-root`（保留 `data-profile`/`data-resource-uri`）与 `overseer_board_list`、禁 `<!--` 与裸闭合标签、通过 `node:vm` `Script` 语法检验。
5. **代码擦除、单文件职责与测试卫生**：
   - 启用 `strict`/`noEmit`/`erasableSyntaxOnly`/`verbatimModuleSyntax`/`allowImportingTsExtensions`/`preserveSymlinks: false`；其余 6 包与 Node 侧保持纯 `.ts` 且相对导入必带 `.ts` 后缀，`@ovsr/ui` 额外启用 `jsx: "react-jsx"`（保持 `types: []`）并允许显式 `.tsx` 相对导入；不设生产与测试单文件行数硬上限（按职责内聚拆分，`scripts/check-capacity.ts` 默认 ~800 行仅作非阻塞软参考）；`tests/unit/` 禁 `node:child_process` 与构建脚本；离线测试命令强排 `tests/live/`。
6. **本地 IPC 单飞互斥与写投递红线**：
   - Sidecar HTTP 仅绑 `127.0.0.1`，OS 内核排他端点保障单飞零双启动；`ipcMajor !== 4` 一律 Fail-Closed 报 `SIDECAR_PROTOCOL`；`instanceId`/`profile` 不匹配由 HTTP `409` 与客户端全链路拒收（`INSTANCE_MISMATCH`）；写后断线或超时一律报 `WRITE_UNCERTAIN`（`retryable: false`），严禁自动重投。
   - `packages/platform/src/kernel-mutex.ts#resolveKernelMutexPath` 经 `foldPathKey(normalizeWinPath(realpathSafe(targetDir, resolveReal)), process.platform)` 剥离 `\\?\` 与尾斜杠，保障不同路径形态哈希出同一 OS 排他端点；`packages/platform/src/layout.ts#decodeLocalPathOrFileUri` 与 `assertAbsoluteLocalPathOrFileUri` 在 `file://` URI 解码及百分号还原后统一执行 `@ovsr/platform#assertSafeLocalPath` 本地路径守卫，对 UNC/网络路径（含 `file:////server/share`）、Windows 设备路径（`\\.\...`）与 NTFS ADS（含 `file:///C:/repo%3Aads`、`\\?\C:\a\b:$DATA`）以及驱动器相对路径（`C:foo`）一律抛 `ContractError(INVALID_INPUT)` 拒收，同时放行合法扩展本地路径 `\\?\C:\repo` 与 `file://LOCALHOST/C:/repo`（为普通查询、Roots 与看板三层入口提供统一契约）；`scripts/fs-swap.ts` 薄委托 `@ovsr/platform#renameSyncWithWinRetry`（保留两阶段回滚与备份路径披露），`scripts/local-install-swap.ts` 复用 `renameSyncWithWinRetry`（透传自定义 hooks 与保留 `windows_file_fallback`），`scripts/live.ts` 早退清理补齐 `{ recursive: true, force: true, maxRetries: 5, retryDelay: 50 }` 与 `try/catch`；`packages/platform/src/env.ts` 提供纯函数大小写无关读写（`readEnvCaseInsensitive`/`setEnvCaseInsensitive`/`deleteEnvCaseInsensitive`）供多模块与 `scripts/takeover-helpers.ts#prepareIsolatedChildEnv` 复用；`packages/platform/src/path-lexical.ts` 与 `packages/platform/src/fs-atomic.ts` 保持零内部依赖与零 `node:sqlite`（异步层零 `Atomics.wait`）。

## 权威代码与测试锚点

### 协议、路径布局与启动守卫
- 双 Profile 身份源：`packages/protocol/src/identity.ts#PLUGIN_IDENTITY`、`packages/protocol/src/identity.ts#resolvePluginIdentity`、`packages/protocol/src/identity.ts#isPluginProfile`
- 版本与错误契约：`packages/protocol/src/version.ts#OVERSEER_VERSION`、`packages/protocol/src/version.ts#IPC_MAJOR`、`packages/protocol/src/errors.ts#ERROR_CODES`、`packages/protocol/src/errors.ts#ContractError`、`packages/protocol/src/sidecar-error.ts#serializeSidecarError`、`packages/protocol/src/sidecar-error.ts#deserializeSidecarError`
- 浏览器白名单与工具表：`packages/protocol/src/ui.ts#BOARD_TOOL_NAMES`、`packages/protocol/src/ui.ts#BOARD_EXIT_CLASS_META`、`packages/protocol/src/ui.ts#SUGGESTED_ACTION_LABELS`、`packages/protocol/src/tools.ts#buildCanonicalToolDefinitions`、`packages/protocol/src/tools.ts#HOST_ONLY_TOOL_NAMES`
- 路径布局、词法守卫、原子 FS、环境与启动守卫：`packages/platform/src/path-lexical.ts#normalizeWinPath`、`packages/platform/src/path-lexical.ts#foldPathKey`、`packages/platform/src/path-lexical.ts#isWithinRootWin`、`packages/platform/src/path-lexical.ts#classifyUnsafeLocalPath`、`packages/platform/src/path-lexical.ts#assertSafeLocalPath`、`packages/platform/src/path-lexical.ts#isNativeAbsoluteLocalPath`、`packages/platform/src/fs-atomic.ts#renameSyncWithWinRetry`、`packages/platform/src/fs-atomic.ts#writeFileAtomicSync`、`packages/platform/src/fs-atomic.ts#renameWithWinRetry`、`packages/platform/src/fs-atomic.ts#writeFileAtomicAsync`、`packages/platform/src/env.ts#readEnvCaseInsensitive`、`packages/platform/src/env.ts#setEnvCaseInsensitive`、`packages/platform/src/env.ts#deleteEnvCaseInsensitive`、`packages/platform/src/layout.ts#createRuntimeLayout`、`packages/platform/src/layout.ts#assertIsolatedNextDataDir`、`packages/platform/src/layout.ts#decodeLocalPathOrFileUri`、`packages/platform/src/layout.ts#assertAbsoluteLocalPathOrFileUri`、`packages/platform/src/layout.ts#realpathSafe`、`packages/platform/src/startup-guard.ts#assertRuntimeStartupGuards`、`packages/platform/src/startup-guard.ts#parsePluginCliPaths`
- 统一 IPC、运行态诊断、内核互斥、旧版共存守卫与诊断：`packages/platform/src/ipc.ts#IpcClient`、`packages/platform/src/runtime-state.ts#inspectRuntimeState`、`packages/platform/src/runtime-state.ts#readRuntimeState`、`packages/platform/src/kernel-mutex.ts#resolveKernelMutexPath`、`packages/platform/src/kernel-mutex.ts#tryAcquireKernelMutex`、`packages/platform/src/kernel-mutex.ts#resolveSidecarKernelMutexPath`、`packages/platform/src/kernel-mutex.ts#tryAcquireSidecarKernelMutex`、`packages/platform/src/legacy-sidecar.ts#assertNoActiveLegacySidecar`、`packages/platform/src/legacy-sidecar.ts#drainLegacySidecar`、`packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard`、`packages/platform/src/doctor.ts#runDoctor`

### 服务端双入口与 `@ovsr/ui` React 19 模块
- 存储与驱动：`packages/store/src/index.ts#openStore`、`packages/drivers/src/registry.ts#createDefaultDriverRegistry`、`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/drivers/src/codex-gpt.ts#createCodexGptDriver`、`packages/drivers/src/hermes-acp.ts#createHermesAcpDriver`
- Sidecar 与 MCP 双入口：`packages/sidecar/src/entry.ts#startSidecar`、`packages/sidecar/src/entry.ts#runSidecarCli`、`packages/sidecar/src/bin.ts`、`packages/mcp/src/entry.ts#createMcpServer`、`packages/mcp/src/entry.ts#runMcpCli`、`packages/mcp/src/stdio-transport.ts#attachStdioTransport`、`packages/mcp/src/stdio-transport.ts#MAX_STDIO_FRAME_BYTES`、`packages/mcp/src/bin.ts`
- UI 装配与唯一自动挂载：`packages/ui/src/index.ts`、`packages/ui/src/react-mount.tsx#mountReactBoard`、`packages/ui/src/board-lifecycle.ts#attachBoardLifecycle`、`packages/ui/src/host-bridge.ts#applyHostThemeAndStyles`、`packages/ui/src/host-bridge.ts#openAuxFileView`、`packages/ui/src/host-bridge.ts#toFileUri`、`packages/ui/src/host-context.ts#attachHostModelContext`、`packages/ui/src/boot.ts`
- UI 纯逻辑内核：`packages/ui/src/state-store.ts#mergeBoardSnapshot`、`packages/ui/src/controller.ts#createBoardController`、`packages/ui/src/rpc-queue.ts#createBoardRpcQueue`、`packages/ui/src/markdown-ast.ts#parseMarkdownAst`、`packages/ui/src/template-visuals.ts#deriveBlockingBlindVisual`、`packages/ui/src/review-loop-visuals.ts#deriveReviewLoopRail`、`packages/ui/src/salon-visuals.ts#deriveSalonConsensusMatrix`、`packages/ui/src/run-observability.ts#deriveToolEventsSummary`、`packages/ui/src/run-observability.ts#deriveAgyUsageSummaryDisplay`
- UI React 19 组件：`packages/ui/src/BoardApp.tsx#BoardApp`、`packages/ui/src/components/CaseDetailView.tsx#CaseDetailView`、`packages/ui/src/components/CaseTemplateVisuals.tsx#CaseTemplateVisuals`、`packages/ui/src/components/RunDetailView.tsx#RunDetailView`、`packages/ui/src/components/DiffViewer.tsx#DiffViewer`、`packages/ui/src/components/ContextPreviewModal.tsx#ContextPreviewModal`、`packages/ui/src/components/SafeMarkdown.tsx#SafeMarkdown`

### 13 文件静态包、配置与守卫测试
- 白名单与静态构建：`scripts/bundle-manifest.ts#SKILL_REFERENCE_FILES`、`scripts/bundle-manifest.ts#SKILL_BUNDLE_FILES`、`scripts/bundle-manifest.ts#RELEASE_BUNDLE_FILES`、`scripts/bundle-manifest.ts#STATIC_RUNTIME_REQUIRED_FILES`、`scripts/bundle-manifest.ts#FORBIDDEN_BUNDLE_PATHS`、`scripts/bundle-manifest.ts#PLUGIN_METADATA`、`scripts/bundle-manifest.ts#MCP_SERVER_CONFIG_SPEC`、`scripts/ast-security.ts#scanModuleSecurityAst`、`scripts/check-capacity.ts#checkFilesCapacity`、`scripts/build.ts#buildAll`、`scripts/build.ts#assembleRelease`、`scripts/build.ts#buildBundledReadme`、`scripts/build.ts#buildBundledRulesAgents`、`scripts/version.ts#checkVersionSync`
- 静态构建门禁：`scripts/build-guards.ts#assertNodeBundleIsolation`、`scripts/build-guards.ts#assertRuntimeBundleCodeAst`、`scripts/build-guards.ts#assertBoardHtmlIsolation`、`scripts/build-guards.ts#evaluateBoardHtmlSizeAdvisory`、`scripts/build-guards.ts#BOARD_HTML_MINIFIED_BASELINE_BYTES`、`scripts/build-guards.ts#BOARD_HTML_SOFT_WARN_BYTES`
- 发行归档与本机双入口刷新：`scripts/zip.ts#createZipFromDirectory`、`scripts/zip.ts#readZipEntries`、`scripts/zip.ts#extractZipToDirectory`、`scripts/release.ts#createReleaseArchive`、`scripts/release.ts#verifyAndLoadReleaseArchive`、`scripts/release.ts#verifyReleaseArchive`、`scripts/fs-swap.ts#renameSyncWithWinRetry`、`scripts/fs-swap.ts#replaceDirectoryAtomically`、`scripts/local-install-paths.ts#resolveAndValidateInstallPaths`、`scripts/local-install-scan.ts#scanTargetBundleStrict`、`scripts/local-install-report.ts#buildActionHints`、`scripts/local-install-core.ts#runLocalInstall`、`scripts/local-install-swap.ts#applyTwoPhaseSwap`、`scripts/refresh-next.ts#runRefreshNext`、`scripts/install-release.ts#runInstallRelease`
- 实机隔离与接管演练：`scripts/live.ts#assertLiveIsolation`、`scripts/live.ts#runIsolatedLiveTests`、`scripts/replica-audit.ts#runReplicaAudit`、`scripts/takeover-rehearsal.ts#assertRehearsalPathIsolated`、`scripts/takeover-rehearsal.ts#assertRehearsalPathsIsolated`、`scripts/takeover-rehearsal.ts#checkUnreleasedUnknownRuns`、`scripts/takeover-rehearsal.ts#checkIncompleteActiveRuns`、`scripts/takeover-rehearsal.ts#runTakeoverRehearsal`、`scripts/takeover-helpers.ts#prepareIsolatedChildEnv`
- TS 三分层配置与 CI 工作流：`packages/protocol/tsconfig.json`、`packages/ui/tsconfig.json`、`tsconfig.base.json`、`tsconfig.node.json`、`.github/workflows/ci.yml`
- 守卫与测试套件：`tests/architecture/layers.test.ts`、`tests/architecture/test-hygiene.test.ts`、`tests/architecture/spec-guard.test.ts`、`tests/unit/platform/path-lexical-and-guards.test.ts`、`tests/unit/platform/fs-atomic.test.ts`、`tests/integration/win-fs-path-hardening.test.ts`、`tests/support/ts-ast.ts`、`tests/support/mem-dom.ts`、`tests/support/react-dom-env.ts`、`tests/unit/ui/board.test.ts`、`tests/unit/ui/board-state-and-cards.test.ts`、`tests/unit/ui/wave4-observability.test.ts`、`tests/unit/ui/wave4-template-regressions.test.ts`、`tests/integration/ui-react-board.test.ts`、`tests/integration/ui-react-wave4.test.ts`、`tests/integration/gate0-workspace.test.ts`、`tests/system/gate0-bundle-smoke.test.ts`、`tests/system/gate2-bundle-acp.test.ts`、`tests/system/gate5-bundle-11files.test.ts`、`tests/system/gate6-release-and-takeover.test.ts`、`tests/system/gate6-rework-regressions.test.ts`、`tests/live/isolated-live-harness.test.ts`

## 核心契约表

### 1. 7 包单向 DAG 与导出矩阵

```mermaid
flowchart LR
  protocol["@ovsr/protocol (零 node:* / 零 DOM)"]
  platform["@ovsr/platform (./ipc, ./doctor)"]
  store["@ovsr/store (动态 node:sqlite)"]
  drivers["@ovsr/drivers (./probe)"]
  sidecar["@ovsr/sidecar (entry / bin)"]
  mcp["@ovsr/mcp (entry / bin)"]
  ui["@ovsr/ui (index / boot)"]

  platform --> protocol
  store --> protocol
  store --> platform
  drivers --> protocol
  drivers --> platform
  sidecar --> protocol
  sidecar --> platform
  sidecar --> store
  sidecar --> drivers
  mcp --> protocol
  mcp --> platform
  ui -->|仅 ./ui| protocol
```

| 包名 | `exports` 子路径 | 允许内部依赖 | 运行期外部依赖 | 核心隔离约束 |
| :--- | :--- | :--- | :--- | :--- |
| `@ovsr/protocol` | `.` / `./ui` / `./tools` | 无 | 无 | 零 `node:*`、零 DOM；`./ui` 零主持工具名 |
| `@ovsr/platform` | `.` / `./ipc` / `./doctor` | `@ovsr/protocol` | 仅 `node:*` | 禁反引 `store`/`drivers`/`sidecar` |
| `@ovsr/store` | `.` | `protocol`/`platform` | 仅 `node:*` | `node:sqlite` 仅动态 `await import()` |
| `@ovsr/drivers` | `.` / `./probe` | `protocol`/`platform` | 仅 `node:*` | 三平级驱动注册表与可注入 `./probe` |
| `@ovsr/sidecar` | `.` / `./entry` | `protocol`/`platform`/`store`/`drivers` | 仅 `node:*` | `entry.ts` 零自启、`bin.ts` 唯一自启 |
| `@ovsr/mcp` | `.` / `./entry` | `protocol`/`platform` | 仅 `node:*` | 封死 `store`/`drivers`/`sidecar`/`ui` 与 `node:sqlite` |
| `@ovsr/ui` | `.` / `./boot` | 仅 `@ovsr/protocol/ui` | `@modelcontextprotocol/ext-apps`、`react`、`react-dom`、`zod` | 零 `node:*`、自有源码零 DOM HTML 注入、内部无环 |

### 2. TS 三分层配置与 `@ovsr/ui` React 19 模块职责矩阵

| 配置文件 | `types` / `lib` | 校验范围 | 隔离目标 |
| :--- | :--- | :--- | :--- |
| `packages/protocol/tsconfig.json` | `types: []` / `ES2022` | `packages/protocol/src/**/*.ts` | 零 Node、零 DOM 类型污染 |
| `tsconfig.node.json` | `types: ["node"]` / `ES2022` | 5 个 Node 包 + `scripts/` + `tests/` | Node 22 原生擦除直跑校验 |
| `packages/ui/tsconfig.json` | `types: []` / `ES2022, DOM, DOM.Iterable` / `jsx: "react-jsx"` | `packages/ui/src/**/*.ts` + `src/**/*.tsx` | 纯浏览器 React 19 环境，零 `@types/node` |

| UI 模块 | 职责边界 |
| :--- | :--- |
| `index.ts` / `react-mount.tsx` / `boot.ts` | `index.ts` 纯 `.ts` 零副作用导出纯逻辑/宿主桥/可观测性推导 API（供 `test:portable` 直跑）；`react-mount.tsx#mountReactBoard` 负责 React 19 `createRoot` 挂载；`boot.ts` 唯一浏览器自动挂载 |
| `state-store.ts` / `conversation-lanes.ts` / `conversation-lane-labels.ts` / `waterfall-layout.ts` / `popover-geometry.ts` / `controller.ts` / `rpc-queue.ts` | 纯状态、冻结不可变视图快照、`detailAnchorKey` 锚点与双向钻取保活、活跃按根会话聚类（`activeLanes` `本会话` 置顶）与历史默认近 2 条可折叠根会话泳道（会话标题派生抽离至包内私有 `conversation-lane-labels.ts`）、包内私有零 DOM 单列宽瀑布流引擎（`waterfall-layout.ts`）与 Popover 几何/`evenodd` 镂空引擎（均不从 `index.ts` 导出）、双游标防截断合并与会话丢失降级、Case 权威版本比较、`<= 4` 并发与高优 `overseer_stop` 队列、无活跃退避与盲审安全 `afterPostId` 续拉、32 KiB 切片与筛选回滚 |
| `BoardApp.tsx` / `components/*.tsx` | React 19 通栏冷色活跃底带 + 自适应单列宽瀑布流画布（`WaterfallGrid.tsx`，单 `ResizeObserver` 监听宽高联动重排）+ 全宽锚定浮动 Popover（`AnchoredDetailPopover.tsx` 承接 `evenodd` 镂空、翻转/微滚/降级、防失明吸顶顶栏与焦点归还）、TopBar/KPI/抽屉、`MasterList*.tsx` 一体单壳 `.ov-unit-card` 与方案 B 紧凑附庸清单、`HistoryPagerNode.tsx` 底部统一分页节点、Case/Run 详情、着色 Diff、`SafeMarkdown` 与 `ContextPreviewModal` |
| `host-bridge.ts` / `host-context.ts` / `blind-visibility.ts` / `markdown-ast.ts` / `*-visuals.ts` / `run-observability.ts` | Antigravity 宿主 32 项语义变量全联动与差量清理（WCAG AA 主色对比度 + 品牌强调/信息蓝分层）、`toggle-aux-pane(fileView)`、`updateModelContext` 校验（永久禁 `sendMessage`）、盲审状态切换检测与活跃 `ask_human` 提取、安全有界 Markdown GFM AST 与模板/Run 可观测性纯推导 |

### 3. 13 文件纯静态单层插件包白名单与 `metafile` / AST 门禁

| 类别 | 精确路径清单 / 断言规则 |
| :--- | :--- |
| 13 文件白名单（`RELEASE_BUNDLE_FILES`） | `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/overseer/SKILL.md`、`skills/overseer/workers-config.md`、`skills/overseer/multi-window.md`、`skills/overseer/ops-and-params.md`、`dist/board.html`、`runtime/run-mcp.mjs`、`runtime/run-sidecar.mjs`、`README.md`、`LICENSE`、`NOTICE` |
| 运行必检原 8 项（`STATIC_RUNTIME_REQUIRED_FILES`） | 显式按文件名列举（严禁用 `.slice(0, 8)` 派生）：`plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/overseer/SKILL.md`、`skills/overseer/workers-config.md`、`dist/board.html`、`runtime/run-mcp.mjs`、`runtime/run-sidecar.mjs` |
| 7 项禁用路径（`FORBIDDEN_BUNDLE_PATHS`） | `sidecars`、`src`、`node_modules`、`runtime/repo-root.json`、`runtime/setup.mjs`、`runtime/wait-run.mjs`、`runtime/release-manifest.json` |
| `plugin.json` 规范 8 键 | 仅允许 `name, displayName, description, version, author, homepage, repository, suggestedPrompts`；严禁 `disabled`；`description` 以 `v<version> ` 开头；`suggestedPrompts` 1..3 非空串 |
| `mcp_config.json` 规范 | `mcpServers[identity.mcpServerName]` 具备 `command: "node"`、`args: ["${PLUGIN_ROOT}/runtime/run-mcp.mjs", "--plugin-root=${PLUGIN_ROOT}", "--plugin-data=${PLUGIN_DATA}"]`、`timeoutSeconds: 660`、双后台等待工具 |
| `run-mcp.mjs` 门禁 | `< 16 MiB`、零 `node_modules/`、零 `store/drivers/sidecar/ui`、零 `node:sqlite`、必含 `peer-server.ts`、4 守卫标识与 `--plugin-root=`/`--plugin-data=`、禁 `repo-root.json`/`DEV_LOCATOR_MISSING` |
| `run-sidecar.mjs` 门禁 | `< 16 MiB`、零 `node_modules/`、零 `mcp/ui`、必含 `agy-acp.ts`/`codex-gpt.ts`/`hermes-acp.ts`/`worktrees.ts`/`source-context.ts`、禁静态 `node:sqlite`、含 4 守卫标识 |
| `dist/board.html` 门禁 | `< 10 MiB` 通用硬上限 + `evaluateBoardHtmlSizeAdvisory` 非阻塞软告警（`910 KiB` 压缩基线，相对增长 `> +64 KiB` **或** `> +8%` 触发 `growth_rate`，绝对体量 `> 1.5 MiB` 触发 `soft_ceiling`）、`NODE_ENV="production"` IIFE、禁 `*.development.*`、第三方白名单 `ALLOWED_BOARD_THIRD_PARTY_PACKAGES`（7 包）、`vm.Script` 语法合法、前 1024 B UTF-8、单 `<style>`/单 `<script>`、含 `#overseer-root` 与 `overseer_board_list`；自有源码与非豁免第三方包 AST 均禁 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`dangerouslySetInnerHTML`（仅 `react-dom` 豁免内部 `innerHTML`/`dangerouslySetInnerHTML`，`react-dom` 与最终产物仍禁 `outerHTML`/`insertAdjacentHTML`）；产物禁 AST `node:*`/5 主持工具令牌/裸闭合/`<!--`/`.ov-salon-` |
| 发行 ZIP32 与 `verifyReleaseArchive` | 单卷确定性 ZIP32（`<pluginName>-v<version>-win-local.zip` + 唯一行 `.zip.sha256`）、头一致性/无跨卷/无 ZIP64/Store&Deflate/无符号链接/32 MiB 单项 & 64 MiB 总计/CRC32 核验、唯一 `<pluginName>/` 根精确 13 文件、全文本零本机路径泄漏、重复执行双运行包 AST 安全导入断言，验包失败立即删除本次 `.zip` 与 `.zip.sha256` |
| 离线接管与回退演练门禁 | `scripts/takeover-rehearsal.ts` 全分步强拦截现役/正式默认/仓内路径并限定隔离临时目录，校验 OS 内核单飞锁归属防误触外部实例；按序执行排空预检 → 只读双门禁（未释放 `unknown` + 未终态在途 Run）→ 停旧与备份 → 验包切换与精确历史点查（异常自动停新回退）→ 逐字节摘要回退与旧版复启 |

### 4. `RuntimeLayout`、双 Profile 身份与 IPC 错误矩阵

| Profile | `pluginName` | `mcpServerName` | `boardResourceUri` | `worktreeDirName` |
| :--- | :--- | :--- | :--- | :--- |
| `next` | `agy-overseer-next` | `overseer-next` | `ui://agy-overseer-next/board.html` | `agy-overseer-next-worktrees` |
| `release` | `agy-overseer` | `overseer` | `ui://agy-overseer/board.html` | `agy-overseer-worktrees` |

| `RuntimeLayout` 字段 | 开发态（`mode: 'dev'`） | 静态包态（`mode: 'bundle'`） | 说明 |
| :--- | :--- | :--- | :--- |
| `pluginDataDir` | 显式参 / 环境变量 / `<root>/dev-temp/<pluginName>-data` | 显式参 / 环境变量 / `<temp>/<pluginName>-data` | `OVSR_PLUGIN_DATA`/`PLUGIN_DATA` 大小写无关读取；`homeDir`/`tempDir` 优先消费 `options.env`（`USERPROFILE`/`HOME`、`TEMP`/`TMP`/`TMPDIR`）再回退 `os.homedir()`/`os.tmpdir()`；`next` 对 `pluginDataDir`/`worktreesDir`/`signalsDir` 三目录双检 `options.env` 与真实宿主目录；`decodeLocalPathOrFileUri`/`assertAbsoluteLocalPathOrFileUri` 解码后统一拒收 UNC（含 `file:////server/share`）、设备路径（`\\.\...`）与 NTFS ADS（含 `file:///C:/repo%3Aads`）并放行 `file://LOCALHOST/C:/repo` 与 `\\?\C:\repo` |
| `dbPath` / `runsDir` | `<pluginDataDir>/overseer-v4.sqlite` 与 `runs-v4` | 同左 | 维持 v4 账本与运行产物目录布局 |
| `runtimeStatePath` / `lockPath` | `<pluginDataDir>/sidecar-runtime.json` 与 `sidecar.lock` | 同左 | 内核互斥端点赢家原子落盘，零竞态删锁 |
| `worktreesDir` / `signalsDir` | `<temp>/<worktreeDirName>` 与 `<temp>/<pluginName>-signals` | 同左 | 工作树与 `.done` 完成信号物理隔离 |
| `mcpEntryPath` / `sidecarEntryPath` | `packages/{mcp,sidecar}/src/bin.ts` | `<root>/runtime/run-{mcp,sidecar}.mjs` | 静态包经 `__OVSR_BUILD_MODE__ = "bundle"` 锁定 |
| `boardHtmlPath` | `<root>/dist/board.html` | `<root>/dist/board.html` | 单文件内联只读看板，支持 `--plugin-root=` 定位 |

| 异常场景 | 判定位置 | 返回错误码 | 重试策略 |
| :--- | :--- | :--- | :--- |
| 运行态文件六态：`absent`（`ENOENT`） | `inspectRuntimeState` → `{ status: 'absent' }` / `readRuntimeState` → `null` | 无错误（正常冷态） | `runDoctor` 记 `sidecar-ipc: skipped`，允许正常拉起 Sidecar |
| 运行态文件六态：`present`（结构与 `ipcMajor === 4` 合法） | `inspectRuntimeState` → `{ status: 'present', runtime }` / `readRuntimeState` → `runtime` | 无错误 | `runDoctor` 核验 `runtime.profile === layout.profile`（不符 `fail`）并探测 `/v1/health`（`SIDECAR_PROTOCOL`/`INSTANCE_MISMATCH` 记 `fail`，其他异常记 `warn`） |
| 运行态文件六态：`corrupt` / `incompatible`（JSON/字段损或 `ipcMajor !== 4`） | `inspectRuntimeState` / `readRuntimeState` / `startSidecar` / `IpcClient` / `runDoctor` | `SIDECAR_PROTOCOL`（`incompatible` 附 `expected`/`actual`） | Fail-Closed，严禁覆写或跨代接管；`runDoctor` 报 `fail` |
| 运行态文件六态：`unreadable`（`EPERM`/`EACCES`） / `io_error` | `inspectRuntimeState` / `readRuntimeState` / `SidecarLauncher` / `runDoctor` | `SIDECAR_UNAVAILABLE`（附 `details.errorCode`） | Fail-Closed，绝不返回 `null` 或伪装为 `SIDECAR_PROTOCOL`；`SidecarLauncher` 零 spawn，`runDoctor` 报 `fail`（`report.ok === false`） |
| `instanceId` 或 `profile` 不匹配 | Sidecar HTTP `409` / `SidecarLauncher` / `IpcClient` | `INSTANCE_MISMATCH` | 立即拒收，杜绝跨通道与跨实例串台 |
| `isWrite: true` 发后断线或超时 | `IpcClient#request` | `WRITE_UNCERTAIN` | `retryable: false`，严禁自动重投 |
| 同 `PLUGIN_DATA` 并发启动 | `startSidecar` 内核排他端点 | `BUSY` 或安全复用 | 崩溃由内核自动回收，保证单一活跃 Sidecar |
| 旧版 `v4.3.0` Sidecar 在线共存 | `SidecarLauncher` / `startSidecar` 双检 `sidecar-ipc.json` 与 `sidecar-lock.sqlite` | `BUSY`（`legacy_sidecar_active` / `legacy_sidecar_lock_active`） | Fail-Closed，须显式停稳旧版再启动，杜绝双 Sidecar 写库 |

### 5. 离线校验命令与 Gate 5 / Gate 6 必打穿接缝

| 命令 / 接缝 | 覆盖与实证锚点 |
| :--- | :--- |
| `pnpm typecheck` / `pnpm run version:check` | 三套 `tsconfig` 零错误；根/协议/7 子包/`plugin/plugin.json` 版本与规范 8 键完全同步 |
| `pnpm run test:portable` / `pnpm test` | `tests/unit/protocol` + `tests/unit/ui` 零 Node I/O；`tests/architecture` AST 分层/无环/CSS/卫生/Spec 守卫含负向自检 |
| `pnpm run build` / `pnpm run release` / `pnpm run verify` / `pnpm test:all` | 输出双静包 + `board.html` + 13 文件单层目录与校验过的发行 ZIP/`.sha256`；`verify` 串联 `typecheck` → `version:check` → `test` → `build`；全量离线套件强排 `tests/live/`；`.github/workflows/ci.yml` 仅在 Windows `Run full offline test suite` 单步覆写 `$env:TEMP`/`$env:TMP` 为 `$env:RUNNER_TEMP` 下中文空格目录并在 `finally` 恢复、清理且严格透传退出码（不污染安装/构建/发行，不触碰 `.github/workflows/release.yml`） |
| `pnpm run live`（隔离实机联调） | 经 `scripts/live.ts --profile=next` 强校验隔离目录后运行 `tests/live/isolated-live-harness.test.ts`，缺驱动诚实跳过不伪造通过 |
| Gate 0 / Gate 2 / Gate 5 静包闭环 | `tests/system/gate0-bundle-smoke.test.ts`、`tests/system/gate2-bundle-acp.test.ts`、`tests/system/gate5-bundle-11files.test.ts`（保留历史文件名）实证仓外零 `node_modules` 实启、ACP/`worktrees`/写后不重投、13 文件白名单与 `resources/read` |
| Gate 6 发行验包与离线副本接管/回退 | `tests/system/gate6-release-and-takeover.test.ts` 实证双 profile ZIP32 打包验包、9 类负向篡改与失败自清理、排空/未释放 `unknown` 门禁/备份/切换/逐字节回退与 `scripts/live.ts` Fail-Closed 守卫 |

## 变更决策与待偿债务

### 已定架构决策
- **根 `devDependencies` 链接 7 包与三重显式隔离防线**：通过 `packages/*/package.json` 依赖校验、`tests/architecture/layers.test.ts`（含 `ImportTypeNode`、跨包相对路径阻断、`@ovsr/protocol/ui` 可达闭包与 UI 无环校验）与 `scripts/build-guards.ts`（`metafile`/AST/`vm.Script` 断言）三层联防；全仓 7 包经 TypeScript AST 核验均已实现运行时值导入零循环。
- **13 文件单层静态包同卷原子装配、显式运行必检与文档治理口径**：
  - `scripts/bundle-manifest.ts` 为单一白名单与发行元数据真相源（导出 `SKILL_REFERENCE_FILES`、`SKILL_BUNDLE_FILES`、`RELEASE_BUNDLE_FILES` 13 文件）；`STATIC_RUNTIME_REQUIRED_FILES` 显式按文件名列举原 8 项运行必检成员（严禁用 `.slice(0, 8)` 派生），保证旧 11 文件齐全目录仅新增 2 篇同级专题时被 `local-install-scan.ts` 正确判为 `non_runtime_change`，同时严禁为兼容旧版回退放宽 `target_unknown_entries` 未知文件保护。
  - `scripts/build.ts` 入口首步执行 `checkVersionSync`，按 `SKILL_BUNDLE_FILES` 遍历拷贝全部技能文档并在 `buildBundledReadme` 动态渲染 `RELEASE_BUNDLE_FILES` 清单，在同卷暂存目录校验无符号链接、零禁用路径与 13 文件精确相等后再 `renameSync` 原子切换，失败自动恢复旧目录。
  - **随包文档治理口径**：不设 `AGENTS.md` / `SKILL.md` / 同级专题文档的绝对行数或字节硬上限，改为在 `plugin-surface-guard.test.ts` 输出非阻塞 `[doc-metrics]` 观测值，由评审与交付关注每次变更增量是否过多或引入跨层冗余。
  - `packages/platform/src/startup-guard.ts` 统一解析 `--plugin-root=`/`--plugin-data=` 与 4 类启动诊断标识（`PLATFORM_UNSUPPORTED`/`WORKER_CONTEXT`/`NODE_UNSUPPORTED`/`SQLITE_UNAVAILABLE`），文本不硬编码 `node:sqlite`，满足 `run-mcp.mjs` 零 SQLite 引用要求。
- **React 19 最小渲染层、AST 分层安全门禁与 29 项稳定公共导出**：
  - `@ovsr/ui` React 渲染层使用 `react`/`react-dom`（固定 `NODE_ENV="production"` 与 automatic JSX），其余 6 包保持纯 `.ts` 与服务端零 `node_modules`；仓根 `NOTICE` 基于 `esbuild` `metafile` 实测列明 `react`、`react-dom`、`scheduler`、`@modelcontextprotocol/ext-apps` 与 `zod` 完整许可声明。
  - `scripts/build-guards.ts#assertBoardHtmlIsolation` 实施 AST 分层安全门禁（自有源码与非豁免第三方包均受 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`dangerouslySetInnerHTML` 完整禁用集约束，仅 `react-dom` 豁免自身内部 `innerHTML`/`dangerouslySetInnerHTML` 且 `react-dom` 与最终产物仍禁 `outerHTML`/`insertAdjacentHTML`；叠加第三方来源白名单与 AST `node:*` 检测规避 `{ node: x }` 误报），并与 `tests/support/ts-ast.ts` 复用 `scripts/ast-security.ts#scanModuleSecurityAst` 单源内核（覆盖 5 类 `createRequire`/`getBuiltinModule` 绕过）；Node 22 `.tsx` 集成测试用 `esbuild` `platform: 'node'` + `createRequire` banner + `tests/support/react-dom-env.ts` 规避 `scheduler` `MessageChannel` 挂起。
  - 看板 UI 内部私有化几何与布局引擎（`conversation-lane-labels.ts`/`popover-geometry.ts`/`waterfall-layout.ts`）并经 `@ovsr/protocol/ui` 纯类型重导出错误与单源原因字典，长期稳定保持 `packages/ui/src/index.ts` 精确 **29 项**纯 `.ts` 公共运行期导出不变；离线预览 `scripts/ui-preview.ts` 引用纯 `.ts` 入口 `scripts/ui-preview-browser.ts`（含 5 套宿主色板与 5 档视口预设，零 `.toString()` 源码拼接）。
- **`dist/board.html` 体积硬上限与膨胀速率软告警**：
  - 因本地桌面 stdio 加载零公网 RTT 且第三方固定底座（`app-with-deps` + React）占比高，且供应链白名单、禁 `*.development.*` 与 AST 安全扫描已独立兜死依赖与质量红线，采用唯一口径：`MAX_BOARD_HTML_BYTES = 10 MiB` 通用硬上限，配合 `scripts/build-guards.ts#evaluateBoardHtmlSizeAdvisory` 非阻塞软告警——以 `BOARD_HTML_MINIFIED_BASELINE_BYTES = 910 KiB` 为压缩体积比较基线，相对增长 `> +64 KiB` **或** `> +8%` 触发 `growth_rate` 软告警，绝对体量 `> 1.5 MiB`（`BOARD_HTML_SOFT_WARN_BYTES`）触发 `soft_ceiling` 软告警，贯通 `scripts/build.ts` 与 `scripts/release.ts#verifyReleaseArchive`（`app-with-deps` 替换评估记入 `docs/inbox.md` `暂缓`）。
- **看板投影与 UI V6 最小适配**：`@ovsr/protocol/ui` 扩展只读 `entityKind` / `policy` / `workerMeta` / `workerInstanceId` / `activeWorkers`；`@ovsr/ui` 仅通过内部切片（`state-model.ts` / `state-merge.ts` / `state-snapshot.ts` / `CatalogDrawers.tsx` / `CaseSeatCards.tsx` / `MasterList*.tsx`）承接持久 Worker 卡、借入席位芯片与双区 Workers 抽屉，同时长期维持 `packages/ui/src/index.ts` 精确 **29 项**纯 `.ts` 公共运行期导出零变动；离线预览新增 `scripts/ui-preview-v6-scenarios.ts` 覆盖 V6 场景。
- **纯 Node 零依赖 ZIP32 发行流水线、路径/FS 分层取舍与可维护性防线**：
  - `scripts/zip.ts`、`scripts/release.ts`、`scripts/live.ts` 与 `scripts/takeover-rehearsal.ts` 仅依赖 `node:*` 实现确定性单卷 ZIP32 打包验包（失败即删归档）、`--profile=next` 实机隔离与接管/逐字节回退演练；为避免围绕行数硬门槛机械拆文件或堆砌波次测试，已移除 `tests/architecture/layers.test.ts` 与 `tests/support/ts-ast.ts` 的 `max-file-lines`（800 行）硬阻断门禁，仅保留 `scripts/check-capacity.ts#checkFilesCapacity` 非阻塞单文件行数余量预检（默认 ~800 行软参考，不设常驻豁免表）。
  - 词法路径守卫与原子 FS 均以零内部依赖叶模块下沉 `@ovsr/platform`，规避 `workspace.ts` ↔ `layout.ts`/`kernel-mutex.ts` 潜在导入环并同步纳入 `validatePlatformAcyclic` 自动守卫；`fs-atomic.ts` 按调用方完成契约拆分为同步/异步两层，严禁将 `Atomics.wait` 扩入异步热路径。
  - Windows CI 中文空格 `TEMP`/`TMP` 仅作用于测试单步，防止污染 `pnpm install` 缓存与离线构建/发行步骤；`win-fs-path-hardening.test.ts` 真卷用例严禁用 `realpathSync` 补丁冒充真实 NTFS Junction 或用长路径自比伪装 8.3 短路径。
  - `packages/protocol/src/sidecar-error.ts` 统一 Sidecar 错误编解码与内部 `retryable` 透传；`packages/mcp/src/stdio-transport.ts` 区分 `inputEnded` 与 `outputClosed`/`close()`，强制 `4 MiB` 单帧 / `8 KiB` 帧头护栏与 `handleMessage` `.catch()` 兜底。

### 待偿债务（随后续波次清偿）
- **Node.js `22.13.x` 最低基线实机回归**：位置 `scripts/build.ts#buildAll`（当前以 `target: 'node22'` 在本机 Node 22.22.x 实测通过）；偿还条件：在 Node `22.13.x` 环境或 CI 矩阵实跑仓外零 `node_modules` 静包冒烟通过后删行。
