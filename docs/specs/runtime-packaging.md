# runtime-packaging — 运行时布局、7 包隔离与纯静态打包契约

> 覆盖域：`PLUGIN_IDENTITY` 双 profile 物理隔离、精确 7 包扁平单向 DAG、TS 配置三分层、`RuntimeLayout`、双入口零自启、零正则 Hack 静态构建（`metafile` + 单次 AST 断言）与仓根静态 `plugin/` 发行基线。

## 边界红线

1. **并行零干扰红线**：
   - `next` profile 物理独立于现役 `agy-overseer` 插件，固定使用 `agy-overseer-next` 插件名、`overseer-next` MCP Server 标识、`ui://agy-overseer-next/board.html` 资源 URI 与 `%TEMP%\agy-overseer-next-worktrees` 工作树目录。
   - `packages/platform/src/layout.ts#assertIsolatedNextDataDir` 在 `profile === 'next'` 时强校验 `PLUGIN_DATA` 绝不指向现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`、现役数据目录或 `~/.codex`，命中即以 `ContractError(INVALID_ARGUMENT)` Fail-Closed 阻断。
2. **精确 7 包扁平单向 DAG**：
   - `packages/` 仅允许 `protocol`、`platform`、`store`、`drivers`、`sidecar`、`mcp`、`ui` 7 个扁平子包，禁止嵌套子包目录；全部声明 `private: true`、`type: "module"`、`workspace:*` 互连且 `exports` 直指 `./src/*.ts`。
   - `@ovsr/protocol` 严禁 `node:*`、DOM 或任何第三方依赖；`@ovsr/protocol/ui` 为浏览器安全只读白名单，严禁引用工具表或包含主持编排工具名。
   - `@ovsr/platform` 仅依赖 `@ovsr/protocol` 与 `node:*`，严禁反向依赖 `store`/`drivers`/`sidecar`；驱动探活须经外部 `DoctorProbe` 注入。
   - `@ovsr/store` 仅依赖 `@ovsr/protocol`、`@ovsr/platform` 与 `node:*`（其中 `node:sqlite` 严禁顶层静态导入或同步 `require`/`createRequire`，仅允许动态 `await import('node:sqlite')`）。
   - `@ovsr/mcp` 仅依赖 `protocol`（含 `./tools`）、`platform`（含 `./ipc`）与 `node:*`，物理封死 `store`/`drivers`/`sidecar`/`ui`，严禁任何形式（静态/动态/字符串）引用 `node:sqlite`。
   - `@ovsr/ui` 仅消费 `@ovsr/protocol/ui`、`@modelcontextprotocol/ext-apps` 与 `zod`；严禁导入 `@ovsr/protocol` 主入口或 `./tools`，严禁 `node:*`、`innerHTML` 与 5 个主持工具令牌。
3. **双入口零自启与零正则 Hack**：
   - 服务端双包将纯库逻辑（`src/entry.ts`）与 CLI 自启（`src/bin.ts`）物理拆离；UI 包将纯库挂载（`src/index.ts#mountBoard`）与浏览器自动挂载（`src/boot.ts`）物理拆离。
   - 导入 `entry.ts` 或 `index.ts` 严禁产生端口监听、锁文件、落盘或子进程副作用；`scripts/build.ts` 直打 `bin.ts`/`boot.ts`，严禁引入正则剥离自启逻辑的打包插件。
4. **服务端运行期零 `node_modules`**：
   - `runtime/run-mcp.mjs` 与 `runtime/run-sidecar.mjs` 必须在仓外无 `node_modules` 目录由 Node.js `>=22.13.0` 直接启动，外部导入仅限 `node:*`。
   - `dist/board.html` 单文件内联全部前端样式与脚本，字节体积严格 `< 10 MiB`。
5. **代码擦除、单文件上限与测试卫生**：
   - 启用 `strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`allowImportingTsExtensions`、`preserveSymlinks: false`；相对导入必须显式带 `.ts` 后缀。
   - 生产源码与测试源码单文件硬上限 `≤ 800` 行；`tests/unit/` 禁 `node:child_process` 与构建脚本；`tests/support/` 禁反引测试；生产源码禁引 `tests/`；所有离线测试命令严禁命中 `tests/live/`。
6. **本地 IPC 防串台、OS 内核级单飞互斥与写投递红线**：
   - Sidecar HTTP 仅绑定 `127.0.0.1`，单飞互斥由按 `pluginDataDir` 派生的 OS 内核排他端点（Windows Named Pipe / Linux Abstract Socket）保障，崩溃由内核自动回收且竞争者严禁按共享路径删除磁盘锁文件，彻底消除失效锁回收 TOCTOU 双启动竞态。
   - 遇 `ipcMajor !== 4` 一律 Fail-Closed 报 `SIDECAR_PROTOCOL`（严禁静默覆盖磁盘既有运行态）；`instanceId` 或 `profile`（`next` vs `release`）不匹配由服务端 HTTP `409` 与客户端/启动器全链路拒收（`INSTANCE_MISMATCH`）。
   - 写请求发出后遭遇断线（含 keep-alive 复用 socket 断连）或超时，一律报 `WRITE_UNCERTAIN`（`retryable: false`），严禁自动重投。

## 权威代码与测试锚点

### 协议与路径布局
- 双 Profile 身份源：`packages/protocol/src/identity.ts#PLUGIN_IDENTITY`、`packages/protocol/src/identity.ts#resolvePluginIdentity`、`packages/protocol/src/identity.ts#isPluginProfile`
- 版本与协议常量：`packages/protocol/src/version.ts#OVERSEER_VERSION`、`packages/protocol/src/version.ts#IPC_MAJOR`
- 错误契约：`packages/protocol/src/errors.ts#ERROR_CODES`、`packages/protocol/src/errors.ts#ContractError`、`packages/protocol/src/errors.ts#isContractError`
- 浏览器白名单与工具清单：`packages/protocol/src/ui.ts#isEphemeralRun`、`packages/protocol/src/tools.ts#CANONICAL_TOOL_NAMES`、`packages/protocol/src/tools.ts#CANONICAL_TOOL_DEFINITIONS`、`packages/protocol/src/tools.ts#HOST_ONLY_TOOL_NAMES`
- 路径布局与隔离护栏：`packages/platform/src/layout.ts#createRuntimeLayout`、`packages/platform/src/layout.ts#assertIsolatedNextDataDir`、`packages/platform/src/layout.ts#realpathSafe`、`packages/platform/src/layout.ts#parseProfileFlag`
- 统一 IPC 与只读诊断：`packages/platform/src/ipc.ts#IpcClient`、`packages/platform/src/ipc.ts#readRuntimeState`、`packages/platform/src/ipc.ts#INSTANCE_ID_HEADER`、`packages/platform/src/doctor.ts#runDoctor`

### 服务端与浏览器双入口
- 动态 SQLite 账本入口：`packages/store/src/index.ts#openStore`、`packages/store/src/index.ts#STORE_SCHEMA_VERSION`
- 驱动注册表、真实驱动与探活：`packages/drivers/src/registry.ts#createDefaultDriverRegistry`、`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/drivers/src/worktrees.ts#createWorktreeManager`、`packages/drivers/src/source-context.ts#prepareCaseContext`、`packages/drivers/src/probe.ts#createDriverDoctorProbe`
- Sidecar 双入口与派发装配：`packages/sidecar/src/entry.ts#startSidecar`、`packages/sidecar/src/dispatch-context.ts#dispatchSingleByWorkspaceMode`、`packages/sidecar/src/entry.ts#runSidecarCli`、`packages/sidecar/src/bin.ts`
- MCP 双入口与单飞拉起：`packages/mcp/src/entry.ts#createMcpServer`、`packages/mcp/src/entry.ts#attachStdioTransport`、`packages/mcp/src/sidecar-launcher.ts#SidecarLauncher`、`packages/mcp/src/bin.ts`
- UI 双入口与样式：`packages/ui/src/index.ts#mountBoard`、`packages/ui/src/index.ts#parseBoardSnapshot`、`packages/ui/src/index.ts#createEmptyBoardSnapshot`、`packages/ui/src/boot.ts`

### 构建脚本、配置与守卫测试
- 静态构建与版本校验：`scripts/build.ts#buildAll`、`scripts/version.ts#checkVersionSync`、`scripts/version.ts#isValidSemver`
- TS 三分层配置：`packages/protocol/tsconfig.json`、`packages/ui/tsconfig.json`（与仓根 `tsconfig.base.json`、`tsconfig.node.json` 配合）
- 架构与测试卫生守卫：`tests/architecture/layers.test.ts`、`tests/architecture/test-hygiene.test.ts`、`tests/architecture/spec-guard.test.ts`
- 分层验证套件：`tests/unit/protocol/protocol.test.ts`、`tests/unit/ui/board.test.ts`、`tests/unit/platform/platform.test.ts`、`tests/integration/gate0-workspace.test.ts`、`tests/system/gate0-bundle-smoke.test.ts`、`tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts`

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
| `@ovsr/store` | `.` | `@ovsr/protocol`、`@ovsr/platform` | 仅 `node:*` | 严禁静态 `node:sqlite`，仅动态 `import()` |
| `@ovsr/drivers` | `.` / `./probe` | `@ovsr/protocol`、`@ovsr/platform` | 仅 `node:*` | 三平级驱动注册表与可注入 `./probe` |
| `@ovsr/sidecar` | `.` / `./entry` | `protocol`/`platform`/`store`/`drivers` | 仅 `node:*` | `entry.ts` 零自启、`bin.ts` 唯一自启 |
| `@ovsr/mcp` | `.` / `./entry` | `@ovsr/protocol`、`@ovsr/platform` | 仅 `node:*` | 物理封死 `store`/`drivers`/`sidecar`/`ui` 与 `node:sqlite` |
| `@ovsr/ui` | `.` / `./boot` | 仅 `@ovsr/protocol/ui` | `@modelcontextprotocol/ext-apps`、`zod` | 零 `node:*`、零 `innerHTML`、零主持工具名 |

### 2. TS 三分层配置矩阵

| 配置文件 | `types` / `lib` | 校验范围 | 隔离目标 |
| :--- | :--- | :--- | :--- |
| `packages/protocol/tsconfig.json` | `types: []` / `ES2022` | `packages/protocol/src/**/*.ts` | 零 Node、零 DOM 类型污染 |
| `tsconfig.node.json` | `types: ["node"]` / `ES2022` | 5 个 Node 包 + `scripts/` + `tests/` | Node 22 原生擦除直跑校验 |
| `packages/ui/tsconfig.json` | `types: []` / `ES2022, DOM, DOM.Iterable` | `packages/ui/src/**/*.ts` | 纯浏览器环境，零 `@types/node` |

### 3. `RuntimeLayout` 路径派生契约

| 字段 | 开发态（`mode: 'dev'`） | 静态包态（`mode: 'bundle'`） | 说明 |
| :--- | :--- | :--- | :--- |
| `pluginDataDir` | 显式参 / `OVSR_PLUGIN_DATA` / `PLUGIN_DATA` / `<root>/dev-temp/<pluginName>-data` | 显式参 / 环境变量 / `<temp>/<pluginName>-data` | 过滤空串环境变量；`next` 强制过 `assertIsolatedNextDataDir`（双向 `realpathSafe` 含多层未创建祖先回溯） |
| `dbPath` | `<pluginDataDir>/overseer-v4.sqlite` | `<pluginDataDir>/overseer-v4.sqlite` | 保持 v4 账本文件名兼容 |
| `runsDir` | `<pluginDataDir>/runs-v4` | `<pluginDataDir>/runs-v4` | 运行产物目录 |
| `runtimeStatePath` | `<pluginDataDir>/sidecar-runtime.json` | `<pluginDataDir>/sidecar-runtime.json` | 临时文件 + `renameSync` 原子落盘 |
| `lockPath` | `<pluginDataDir>/sidecar.lock` | `<pluginDataDir>/sidecar.lock` | 内核互斥端点赢家原子落盘元数据，零竞态删锁 |
| `workersConfigPath` | `<pluginDataDir>/workers.json` | `<pluginDataDir>/workers.json` | Sidecar 只读热加载 |
| `worktreesDir` | `<temp>/<worktreeDirName>` | `<temp>/<worktreeDirName>` | `next` 为 `agy-overseer-next-worktrees` |
| `signalsDir` | `<temp>/<pluginName>-signals` | `<temp>/<pluginName>-signals` | `.done` 完成信号隔离目录，`next` 为 `agy-overseer-next-signals` |
| `mcpEntryPath` | `<root>/packages/mcp/src/bin.ts` | `<root>/runtime/run-mcp.mjs` | 静态包经 `__OVSR_BUILD_MODE__ = "bundle"` 强制 `bundle` |
| `sidecarEntryPath` | `<root>/packages/sidecar/src/bin.ts` | `<root>/runtime/run-sidecar.mjs` | 源码共存目录亦严禁误降级为 `dev` |
| `boardHtmlPath` | `<root>/dist/board.html` | `<root>/dist/board.html` | 单文件内联只读看板 |

### 4. 静态包产物与 `metafile` + AST 门禁

| 入口源码 | 静态产物 | `metafile` 输入禁区 | 外部依赖与 AST 断言 |
| :--- | :--- | :--- | :--- |
| `packages/mcp/src/bin.ts` | `runtime/run-mcp.mjs` | 零 `node_modules/`；零 `packages/{store,drivers,sidecar,ui}/` | 仅 `node:*`；**严禁任何 `node:sqlite`** |
| `packages/sidecar/src/bin.ts` | `runtime/run-sidecar.mjs` | 零 `node_modules/`；零 `packages/{mcp,ui}/`；**必含 `agy-acp.ts`、`worktrees.ts`、`source-context.ts`** | 仅 `node:*`；**严禁静态导入或同步 `require('node:sqlite')`** |
| `packages/ui/src/boot.ts` + `board.css` | `dist/board.html` | 零 `packages/{platform,store,drivers,sidecar,mcp}/` | `< 10 MiB`；零 `node:`、零 `innerHTML`、零 5 个主持工具令牌 |

### 5. 双 Profile 身份、IPC 错误契约与静态 `plugin/` 资产

| Profile | `pluginName` | `mcpServerName` | `boardResourceUri` | `worktreeDirName` |
| :--- | :--- | :--- | :--- | :--- |
| `next` | `agy-overseer-next` | `overseer-next` | `ui://agy-overseer-next/board.html` | `agy-overseer-next-worktrees` |
| `release` | `agy-overseer` | `overseer` | `ui://agy-overseer/board.html` | `agy-overseer-worktrees` |

| 异常场景 | 判定位置 | 返回错误码 | 重试策略 |
| :--- | :--- | :--- | :--- |
| 磁盘或响应 `ipcMajor !== 4` | `readRuntimeState` / `startSidecar` / `IpcClient` / `runDoctor` | `SIDECAR_PROTOCOL` | Fail-Closed，严禁覆写或跨代接管（`doctor` 标 `fail`） |
| `x-ovsr-instance-id` / `x-ovsr-profile` 或运行态不匹配 | Sidecar HTTP `409` / `SidecarLauncher` / `IpcClient` | `INSTANCE_MISMATCH` | 立即拒收，杜绝跨通道与跨实例串台 |
| `isWrite: true` 发后断线或超时 | `IpcClient#request` | `WRITE_UNCERTAIN` | `retryable: false`，严禁自动重投 |
| 同 `PLUGIN_DATA` 并发启动或遗留失效锁 | `startSidecar` 内核排他端点（Named Pipe / Abstract Socket） | `BUSY`（`onExisting: 'error'`）或安全复用 | 崩溃由内核自动回收，保证单一活跃 Sidecar |

- 仓根静态 `plugin/` 资产清单（5 文件）：`plugin.json`（`version` 与根同步、无 `disabled` 字段、`description` 以 `v<version> ` 为前缀）、`mcp_config.json`、`rules/AGENTS.md`、`skills/overseer/SKILL.md`、`skills/overseer/workers-config.md`。

### 6. 离线校验命令口径与 Gate 0 必打穿接缝

| 命令 | 覆盖范围 | 硬门禁要求 |
| :--- | :--- | :--- |
| `pnpm typecheck` | 三套 `tsconfig` 依次 `--noEmit` | 零类型错误、无跨层类型泄漏 |
| `pnpm run version:check` | 根 `package.json`、`packages/protocol/src/version.ts`、`plugin/plugin.json`、7 子包 | 合法 SemVer、无 `disabled`、前缀同步 |
| `pnpm build` | `scripts/build.ts`（支持 `--profile=next\|release` 与 `--out-dir`） | 全量 `metafile` + 单次 AST 断言通过 |
| `pnpm test:portable` | `tests/unit/protocol` + `tests/unit/ui` | 跨平台无头纯单测，零 Node I/O |
| `pnpm test` | `tests/architecture` + `tests/unit` | AST 分层/卫生/Spec 守卫含负向自检 |
| `pnpm test:all` | `architecture` + `unit` + `integration` + `system` | 强门禁排除 `tests/live/` |

| Gate 0 验收接缝 | 守卫/测试锚点 | 实证方式 |
| :--- | :--- | :--- |
| Node 22.18+ `workspace:*` 跨包直跑 `.ts` | `tests/integration/gate0-workspace.test.ts` | 直接原生导入全部 7 包源码并执行 |
| `packages/ui` 零 `@types/node` 与最小内联看板 | `tests/unit/ui/board.test.ts`、`scripts/build.ts#buildAll` | 独立 `tsc` + 纯内存 `mountBoard` + `board.html` 构建断言 |
| 仓外零 `node_modules` 启动双静包与防双启动 | `tests/system/gate0-bundle-smoke.test.ts` | 在 `os.tmpdir()` 独立目录实跑 `run-mcp.mjs` 懒启 `run-sidecar.mjs` |
| `entry.ts` 零自启与错 `instanceId` 拒收 | `tests/integration/gate0-workspace.test.ts`、`tests/system/gate0-bundle-smoke.test.ts` | 动态导入无副作用 + HTTP `409 INSTANCE_MISMATCH` 双向拒收 |
| 架构守卫与离线 glob 负向自检 | `tests/architecture/layers.test.ts`、`tests/architecture/test-hygiene.test.ts` | 构造越界导入、超 800 行与命中 `tests/live/` 确认拦截 |
| Gate 2 完整服务端静包 + 真实 `agy-acp` / `worktrees` / IPC 不重投 | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` | 仓外零 `node_modules` 静包经 `PATH` 包装运行可控 ACP、`worktree`/`reuse` 与写后断线/超时计数 `=1` |

## 变更决策与待偿债务

### 已定架构决策
- **根 `devDependencies` 链接 7 个 `workspace:*` 包与三重显式隔离防线**：根 `package.json` 链接全部 7 个私有子包以支持 `scripts/` 与 `tests/` 用规范 `@ovsr/*` 裸包名直跑 `.ts`；由于 Node 与 TS 向上解析会穿透根 `node_modules/@ovsr/*` 符号链接，开发期与构建期物理隔离实际由三重显式守卫共同保障：`packages/*/package.json` 依赖声明校验 + `tests/architecture/layers.test.ts`（含 `ImportTypeNode`、跨包相对路径阻断与 `@ovsr/protocol/ui` 可达闭包检查）+ `scripts/build.ts`（`metafile` 与产物 AST 断言）。
- **静态包编译期模式锁定**：`scripts/build.ts#buildAll` 为 `run-mcp.mjs` 与 `run-sidecar.mjs` 注入 `__OVSR_BUILD_MODE__ = "bundle"`，经 `runMcpCli` / `runSidecarCli` 透传至 `createRuntimeLayout`，避免在仓根源码共存目录下误降级为 `dev` 拉起 `.ts` 源码。
- **UI 浏览器绑定采用 `@modelcontextprotocol/ext-apps/app-with-deps`**：自包含浏览器端 MCP App 传输，无需额外引入 `@modelcontextprotocol/sdk`，并在 `packages/ui/tsconfig.json` 原生 `NodeNext` 下类型校验通过。
- **无头看板 DOM 适配**：`packages/ui/src/index.ts#mountBoard` 通过最小 `BoardDocumentLike` / `BoardElementLike` 接口解耦全局 `document`，同时满足纯浏览器编译与 `tsconfig.node.json` 无头纯内存单测。
- **Keep-Alive 复用 Socket 的写状态判定**：`packages/platform/src/ipc.ts#IpcClient` 在 `socket` 分配时检测 `req.reusedSocket` 与已建连状态，确保复用连接发生写后断连时准确归类为 `WRITE_UNCERTAIN` 而非可重试连接失败。
- **完整服务端静态包驱动编入守门（Wave 2B）**：`scripts/build.ts#buildAll` 在 `run-sidecar.mjs` 的 `metafile` 校验中显式断言真实 `packages/drivers/src/agy-acp.ts`、`packages/drivers/src/worktrees.ts` 与 `packages/drivers/src/source-context.ts` 已编入产物，防止树摇或接线退化回纯 `fake` 骨架。

### 待偿债务（随后续波次清偿）
- **11 文件单层发行包组装与发布归档校验**：位置 `scripts/build.ts#buildAll`（Wave 0 已落地核心 3 件静态产物与 5 份 `plugin/` 静态资产）；偿还条件：Wave 5 补齐 11 文件单层完包组装、Wave 6 落地发布归档与校验脚本后删行。
- **Node.js `22.13.x` 最低基线实机回归**：位置 `scripts/build.ts#buildAll`（当前以 `target: 'node22'` 在本机 `v22.22.3` 实测通过）；偿还条件：在 Node `22.13.x` 环境或 CI 矩阵实跑仓外零 `node_modules` 静包冒烟通过后删行。
