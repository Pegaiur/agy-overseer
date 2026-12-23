# plan-rewrite — AGY Overseer 净室 TypeScript 重写总计划

> 本文件记录 3+1 沙龙三席（`arch_spec_lead` / `protocol_kernel_auditor` / `pragmatic_delivery_lead`）全员收敛的最终共识，按 `AGENTS.md` **Tier 2 · 多波跨层改造** 计划格式落盘，作为 `agy-overseer-next` 后续 Wave 0–Wave 6 执行的唯一总计划基线。

## 目标与范围

- **目标**：在远端 `Pegaiur/agy-overseer` 独立空历史分支 `next`（本地仓 `W:\dev\repos\agy-overseer-next`）上，完成 `agy-overseer` 的净室 TypeScript + `pnpm workspace` 重写，输出与现役 `v4` 存储/配置/外部协议兼容、无跨代历史包袱、服务端运行期零 `node_modules` 的纯静态插件包。
- **范围**：覆盖并行隔离策略与 GA 停机接替方案、精确 7 包架构与 TS 三分层、零正则 Hack 静态包装配、不变量保留与精简对照、Concliude-Lite 活体 Spec 起步方案，以及 Wave 0–Wave 6 垂直切片分波计划与止损门禁。
- **非目标 / 硬红线**：
  - **纯竞态内核**：目录访问、文件读写与工具审批归宿主 Harness；OVSR 仅守并发竞态、状态真实性、防递归与本地 IPC 防串台。
  - **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。
  - **并行零干扰红线**：并行开发期严禁触碰现役插件目录、现役 Sidecar、现役数据库与宿主/外部凭证配置（详见第 1 节）。

## 总体完成验收标准

1. 精确 7 个扁平私有 workspace 包满足单向依赖 DAG，TS 三分层（零依赖 `protocol` / Node 22 基座 / 浏览器 `ui`）全量 `pnpm typecheck` 零错误。
2. `scripts/build.ts` 零正则 Hack 产出纯静态包：`run-mcp.mjs` 与 `run-sidecar.mjs` 在仓外零 `node_modules` 目录可由 Node `>=22.13.0` 直接启动，`dist/board.html` 体积 `< 10 MiB` 且通过全部 `metafile` + AST 隔离断言。
3. 生产源码与测试单文件均严格 `≤ 800` 行（建议 `≤ 450` 行），`packages/protocol/src/legacy-compat.ts` 严格 `≤ 80` 行，4 份 Concliude-Lite 活体 Spec 通过 `tests/architecture/spec-guard.test.ts`。
4. Wave 0–Wave 6 全部事故接缝测试、4 类合成历史样本离线回归、`verifyReleaseArchive` 校验、隔离实机联调与离线副本接管/回退演练逐门禁通过（缺真实驱动或无法隔离项如实标记）。
5. 并行期全过程实证现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer` 与现役 `overseer-v4.sqlite` 零改动；正式切换须经 Gate 6 人工明确授权后方可执行。

---

## 一、重写定位、并行零干扰隔离与 GA 切换策略

### 1.1 重写定位

- 远端对应 `Pegaiur/agy-overseer` 的独立空历史分支 `next`，本地工作仓为 `W:\dev\repos\agy-overseer-next`，与现役 `W:\dev\repos\agy-overseer`（`main`）完全并行演进。
- 采用净室 TypeScript + `pnpm workspace` 架构：开发/CI 基线为 Node.js `>=22.18.0`（原生 Type Stripping 免构建直跑 `.ts` + `node:test`），终端用户发行运行基线为 Node.js `>=22.13.0`，保持服务端运行期零 `node_modules`（仅依赖 `node:*`）。
- 严格遵循纯竞态内核与防滑向 Orca 红线，不承接宿主权限审批或通用编排器职责。

### 1.2 并行开发期硬隔离（零干扰红线）

- **单一身份配置与构建 profile**：通过单一身份源 `PLUGIN_IDENTITY` 与构建参数 `--profile=next`（默认 `release`）实现物理隔离：
  - `plugin.name`: `"agy-overseer-next"`（`release` 为 `"agy-overseer"`）
  - `displayName`: `"AGY Overseer (Next)"`
  - MCP Server 标识: `"overseer-next"`
  - 看板资源 URI: `"ui://agy-overseer-next/board.html"`
  - 代码内部保留 10 个规范工具名 `overseer_*`（不因 profile 改名导致协议分叉）。
- **数据与临时目录隔离**：
  - 离线开发数据落在仓内 `.gitignore` 的 `dev-temp/plugin-data/`；
  - 自动化测试为每个用例创建独立临时目录；
  - 实机联调仅在独立 `agy-overseer-next` `PLUGIN_DATA` 目录进行（脚本强校验路径绝不指向现役数据目录）；
  - 临时工作树与 AGY 持久会话目录落在 `%TEMP%\agy-overseer-next-worktrees`。
- **绝对禁止项（修订确认）**：
  - 并行期**绝对禁止停用、覆写或触碰**现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`、现役 Sidecar、现役 `overseer-v4.sqlite`、`~/.codex` 或 `~/.gemini/config/config.json`。
  - 并行期实机验证仅使用独立宿主环境、独立测试项目与独立会话；无法在并行期完全隔离验证的条目必须诚实标注为**“待授权正式切换前实测”**。
  - 两套独立 SQLite 无法协调同一物理检出或同一外部线程，**严禁借用现役 Case、现役 Codex 线程或现役工作树**。

### 1.3 成熟后 GA 停机接替策略（须另获明确授权）

- **停机接替流程**：
  1. 排空活跃请求与运行中任务；
  2. 核实账本无未释放的 `unknown` 占位；
  3. 停止旧 Sidecar 进程；
  4. 完整备份现有数据目录；
  5. 切换正式 `PLUGIN_IDENTITY = agy-overseer` 整包替换（前置离线副本接管与可回退演练）。
- **原格式兼容保留**：
  - 数据库维持 `overseer-v4.sqlite`（4 表 `STRICT`、`user_version = 5`）与 `runs-v4/` 目录布局；
  - 配置维持 `workers.json` `schemaVersion: 2`（Sidecar 只读热加载，保留 v1 内存只读归一化不回写）；
  - 外部协议维持 MCP 10 工具、`IPC_MAJOR = 4`、8 个业务 `OPS`、10 个 `overseer_query` 视图、5 态 `wait` 与 13 字段错误分支。
- **防历史分支蔓延硬护栏**：
  - 全部历史缺省兼容严格收拢在单一纯函数模块 `packages/protocol/src/legacy-compat.ts`（**设计预算硬上限 ≤ 80 行**）；
  - 仅在读边界执行 **normalize-on-read**，写路径永远输出最新规范结构，**严禁向状态机、事务层或驱动层散落历史兼容分支**。
  - 明确保留以下 4 类语义：
    1. 旧 `waiting` 按原因投影，旧 `review_completed` 须具备全员显式 `approve` 证据，否则保守归为 `needs_ruling / review_unverified`；
    2. 缺失 `ephemeralTriState` 的旧控制帖跨端幂等重放兼容；
    3. 历史 Case 缺 `codexDefaultEphemeral` 沿用持久语义、历史 Salon 缺 `salonEnd` 沿用 `'explicit'`、旧 `review_loop` 预算兼容及误标临时的持久 `single` 恢复；
    4. `workers.json` v1 内存只读归一化不回写；完整区分 `ephemeral` 省略 / `true` / `false` 三态及结算补丁省略 / 显式 `null`。
- **彻底清零的历史包袱**：
  - 彻底移除 v2.6（`v: 1` + Bearer）与 v3（`ipcMajor === 3`、`evaluateLegacyIdleForTakeover`、`awaitingSalons` / `activeSalons`、跨代复活重试）全部跨代识别与接管逻辑；
  - 遇 `ipcMajor !== 4` 一律 **Fail-Closed**：ctl 诊断报 `SIDECAR_PROTOCOL`，MCP 侧映射为既有公开错误契约；
  - 移除 `overseer-v2.sqlite`、旧 Salon 协议、`repo-root.json`、`release-manifest.json`、28 条考古退役路径检查与全文正则推断评审结论。

---

## 二、`packages/*` 精确 7 包方案、TS 三分层与零 Hack 打包

### 2.1 精确 7 个扁平私有 Workspace 包 + 仓根静态 `plugin/`

全部子包均为 `private: true`、通过 `workspace:*` 互连、`exports` 直指 `./src/*.ts` 免构建直跑，禁止嵌套子目录。

| 包名 | 路径 | `exports` | 允许依赖 | 核心职责与禁区 |
| :--- | :--- | :--- | :--- | :--- |
| `@ovsr/protocol` | `packages/protocol` | `.` / `./ui` / `./tools` | 无（**零 `node:*`、零 DOM**） | 身份/版本/错误码、`CasePlan`/`TurnContext`/`ReviewBasis`/`ExitFact`/`ExitEnvelope`、纯状态判定（含 `isEphemeralRun`/`resolveCodexEphemeralPolicy`）、Workers v2 Schema 与能力表、`ovsr-action`、外部边界校验与幂等意图、Wait 预算、`legacy-compat.ts`（≤80L）、纯 `type` Port 接口；`./ui` 为浏览器安全只读白名单（零工具名），`./tools` 为 10 工具 Schema。 |
| `@ovsr/platform` | `packages/platform` | `.` / `./ipc` / `./doctor` | `@ovsr/protocol` + `node:*` | Windows 路径、`realpathSafe` 唯一出口与黑名单 `buildWorkerEnv`、可执行探测、纯 Node + `taskkill /T /F` 8s 四阶段 `process-tree` 与 `codex-stdio`、Git 只读探测、单一 `RuntimeLayout`、有界 HTTP + 统一 `IpcClient`（合一旧 `ctl`/`mcp` 双实现）、`workers.json` 只读读盘、纯环境/配置/IPC 只读 `doctor`（驱动层探活由外部注入）。**严禁反向依赖 `store`/`drivers`/`sidecar`。** |
| `@ovsr/store` | `packages/store` | `.` | `@ovsr/protocol`、`@ovsr/platform` + `node:*`（`node:sqlite` 仅动态 `await import`） | 4 表 3 态 `STRICT` Schema、单事务推进 + `SAVEPOINT`、跨端幂等、写锁与 `unknown`/`release`、单一盲审可见性过滤、`recover()`（调用 `@ovsr/protocol` 纯决策函数）。**零 `sidecar`/`drivers` 依赖。** |
| `@ovsr/drivers` | `packages/drivers` | `.` / `./probe` | `@ovsr/protocol`、`@ovsr/platform` + `node:*` | `driver-registry`、公共 ACP 传输/会话/生命周期、三平级驱动（`agy-acp`/`codex-gpt`/`hermes-acp`）、`worktrees`（原树重挂 + `scope` 裁剪）、唯一生产/测试共享 `source-context`（贯通 `entryPaths` 与 `imagePaths`）、驱动层 ACP 握手探活 `./probe`。 |
| `@ovsr/sidecar` | `packages/sidecar` | `.` | `@ovsr/protocol`、`@ovsr/platform`、`@ovsr/store`、`@ovsr/drivers` + `node:*` | Case 编排引擎（内部以 `import type` 依赖 Port 接口支持纯内存单测，消除 `fallbackPrepareCaseContext`）、`service`、HTTP IPC 服务端（原子排空 + 5m 空闲退出）、锁、`.done` 信号、Workers 热读；**`src/entry.ts` 纯库零自启，`src/bin.ts` 唯一自启 CLI**。 |
| `@ovsr/mcp` | `packages/mcp` | `.` | `@ovsr/protocol`（含 `./tools`）、`@ovsr/platform`（含 `./ipc`） + `node:*` | 薄 10 工具 MCP Server、双向 `roots/list`、单工具 `peer-server`、`wait-hub`/`wait-orchestrator`/`wait-budget`；**物理封死 `store`/`drivers`/`sidecar`**；**`src/entry.ts` 纯库零自启，`src/bin.ts` 唯一自启 CLI**。 |
| `@ovsr/ui` | `packages/ui` | `.` / `./boot` | `@ovsr/protocol/ui`、`@modelcontextprotocol/ext-apps`、`zod` | 零框架 DOM 看板（含 `board.css`，**禁 `innerHTML`、禁 `node:*`、禁主持工具名**）；**`src/index.ts` 纯库导出 `mountBoard`，`src/boot.ts` 唯一浏览器自动挂载入口**。 |

> **统一 IPC 客户端写投递红线（修订确认）**：`@ovsr/platform` 的 `IpcClient` 仅对**明确未投递**的写请求（例如连接尚未建立即被拒绝）允许重探实例并重连一次；写请求**发出后**遭遇断线或超时，一律返回“待核实”状态并引导调用 `query(request/status)`，**严禁自动重投**。

### 2.2 单向依赖 DAG

```mermaid
flowchart TD
  protocol["@ovsr/protocol (零依赖 / 零 node:* / 零 DOM)"]
  platform["@ovsr/platform (./ipc, ./doctor)"]
  store["@ovsr/store (动态 node:sqlite)"]
  drivers["@ovsr/drivers (./probe)"]
  sidecar["@ovsr/sidecar (entry.ts / bin.ts)"]
  mcp["@ovsr/mcp (entry.ts / bin.ts)"]
  ui["@ovsr/ui (index.ts / boot.ts)"]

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
  ui --> protocol
```

- **物理封死方向**：`@ovsr/mcp` 不得触及 `store`/`drivers`/`sidecar`/`ui`；`@ovsr/sidecar` 不得触及 `mcp`/`ui`；`@ovsr/platform` 不得反向依赖 `store`/`drivers`/`sidecar`；`@ovsr/store` 不得依赖 `drivers`/`sidecar`；`@ovsr/ui` 仅消费 `@ovsr/protocol/ui`。

### 2.3 TypeScript 配置三分层（Wave 0 实施）

| 配置文件 | 关键配置 | 校验范围 |
| :--- | :--- | :--- |
| `tsconfig.base.json` | 去掉 `"types": ["node"]`；保留 `ES2022` / `NodeNext` / `strict` / `noEmit` / `erasableSyntaxOnly` / `verbatimModuleSyntax` / `allowImportingTsExtensions` / `isolatedModules`；禁用 `preserveSymlinks` | 所有子配置共享基座 |
| `packages/protocol/tsconfig.json` | `extends` base + `"types": []`（零 Node、零 DOM） | `@ovsr/protocol` |
| `tsconfig.node.json` | `extends` base + `"types": ["node"]` | 5 个 Node 包、`scripts/`、`tests/` |
| `packages/ui/tsconfig.json` | `extends` base + `"lib": ["ES2022", "DOM", "DOM.Iterable"]` + `"types": []`（零 `@types/node`；若第三方包在 `NodeNext` 下冲突，仅本文件允许 `moduleResolution: "Bundler"`，架构守卫仍强制相对 `.ts` 后缀以支持 Node 22 无头单测） | `@ovsr/ui` |

- `pnpm typecheck` 依次校验上述三套独立配置（`protocol` / `node` / `ui`），防止类型泄漏。

### 2.4 零正则 Hack 静态包装配与防膨胀门禁

- **纯净入口打包**：`esbuild` 直接以真实 CLI/挂载入口打包，彻底消除原仓正则剥离自启逻辑的插件：
  - `packages/mcp/src/bin.ts` → `runtime/run-mcp.mjs`
  - `packages/sidecar/src/bin.ts` → `runtime/run-sidecar.mjs`
  - `packages/ui/src/boot.ts` → `dist/board.html`
- **构建期 `metafile` + 单次 AST 断言**（内置于 `scripts/build.ts`）：
  - `run-mcp.mjs`：零 `node_modules/`、零 `packages/{store,drivers,sidecar,ui}/`、外部仅 `node:*` 且**严禁任何 `node:sqlite`**（含静态与动态）。
  - `run-sidecar.mjs`：零 `node_modules/`、零 `packages/{mcp,ui}/`、外部仅 `node:*` 且**严禁静态 `node:sqlite`**（必须动态 `await import('node:sqlite')`）。
  - `dist/board.html`：体积 `< 10 MiB`、零 `node:`、零 `innerHTML`、零 `overseer_dispatch` / `overseer_case` / `overseer_wait` / `overseer_submit_wait` / `overseer_salon` 令牌。
- **路径与上下文消除硬编码**：统一由 `RuntimeLayout` 派生全部运行时路径，消除相对路径硬编码；工具入参 `entryPaths` 经唯一 `source-context` 贯通到最终 Worker 提示。
- **防膨胀与依赖纪律**：架构守卫自 Wave 0 起强制**生产源码与测试单文件硬上限 `≤ 800` 行（建议 `≤ 450` 行）**；禁止引入 ORM、DI 容器、React、Vite、Vitest；服务端运行期零第三方依赖；开发/CI 基线 Node `>=22.18.0`，终端用户运行基线 Node `>=22.13.0`。

---

## 三、不变量保留 vs 借净室精简清单

| 维度 | 必须保留的不变量 | 借净室彻底精简 / 消除 |
| :--- | :--- | :--- |
| **信任与定位** | 纯竞态内核（权限/审批归宿主）；`realpathSafe` 唯一出口与黑名单 `buildWorkerEnv`；双向 `roots/list`；`PLUGIN_IDENTITY` 单一身份源与防递归 + `instanceId` 校验。 | 消除散落的相对路径硬编码；移除 `repo-root.json`、`release-manifest.json` 与 28 条考古退役路径检查；并行期物理隔离绝不混用现役目录。 |
| **账本与原子性** | `overseer-v4.sqlite` 4 表 3 态 `STRICT` Schema（`user_version = 5`）与 `runs-v4/` 布局；单 `BEGIN IMMEDIATE` 事务推进 + `SAVEPOINT` 局部回滚；一切外部 I/O 与子进程操作严格置于事务外。 | 移除 `overseer-v2.sqlite` 与所有跨代数据库迁移逻辑；动态 `await import('node:sqlite')` 仅存于 `@ovsr/store`；历史缺省兼容统一收拢于 `legacy-compat.ts`（≤80L）读边界。 |
| **幂等、停稳与占位** | 跨端幂等重放与 `REQUEST_CONFLICT`（含缺失 `ephemeralTriState` 旧控制帖兼容）；同检出双写 `BUSY`；`stop` 预占定稿；8s 四阶段（4s/3s/1s）`process-tree` 停稳 + `taskkill /T /F`；6 键 `stopEvidence` 与 `endTurnReceived` 锁存；`unknown` 占位与显式 `release`；`recover()` 0 孤儿微窗口与两级 `pendingWakes`。 | 移除 v2.6（`v: 1` + Bearer）与 v3（`ipcMajor === 3`、`evaluateLegacyIdleForTakeover`、`awaitingSalons`/`activeSalons`、跨代复活重试）；遇 `ipcMajor !== 4` 一律 Fail-Closed；合一 `ctl`/`mcp` 双 IPC 客户端且写后断线/超时严禁自动重投。 |
| **协作协议与盲审** | `CasePlan` / `TurnContext` / `ReviewBasis`（三态）/ `ExitFact` / `ExitEnvelope`；单一盲审可见性过滤及“历史隐藏 / 当前阻断”拆分；Review 5 级仲裁与 `1 + reviewers.length` 配对预算；新 Salon 同轮全员 `complete` 收敛、顾问不计票、盲写轮不收敛；`ask_peer` 深度 1 与预扣 `N+1`、`peer-mcp` 脱离父队列与父停级联；唯一 `resolveResumePlan`；`wait` 5 态（含旧段 `superseded` 不串台）与 512 KiB 4 步裁剪；10 个 `overseer_query` 视图与 13 字段错误分支。 | 移除旧 Salon 协议与全文正则推断评审结论；消除 `fallbackPrepareCaseContext` 兜底分支；旧 `waiting` 与缺证据 `review_completed` 保守投影逻辑仅留 `legacy-compat.ts`。 |
| **驱动、会话与上下文** | 三平级驱动（`agy-acp`/`codex-gpt`/`hermes-acp`）严禁静默降档；`workers.json` v2 只读热加载与改绑重算（v1 内存只读归一化不回写）；Codex `ephemeral` 三态（省略/`true`/`false`）、`codexDefaultEphemeral` 语义、`salon_blind` 持久种子 vs 显式重试强制临时、`thread/resume` 遇 `external_thread_activity` 退预算不新开线程；Hermes 继承 home + 隔离变量 + `memoryKey` 互斥 + 缺 CLI 诚实报错；统一 `source-context`（贯通 `entryPaths`/`imagePaths`），完整来源仅在实际投递后记账；AGY Wire `usageSummary` 不把缺省伪造为 `0`。 | 移除驱动层隐式兜底与测试/生产分叉的上下文拼接器；`@ovsr/platform` 的 `doctor` 仅做纯环境/配置/IPC 只读诊断，驱动层 ACP 握手探活由 `@ovsr/drivers/probe` 外部注入，断开反向依赖。 |
| **发行形态** | 11 文件纯静态单层插件包；服务端运行期零 `node_modules`（仅 `node:*`）；`scripts/release.ts` 生成 ZIP + `.sha256` 并经 `verifyReleaseArchive` 校验；纯浏览器零框架 DOM 看板（禁 `innerHTML`、禁主持工具名）。 | 彻底消除原仓正则剥离自启的打包 Hack；用 `entry.ts`/`bin.ts` 与 `index.ts`/`boot.ts` 双入口 + `esbuild` `metafile` 与 AST 断言替代脆弱文本替换。 |

---

## 四、轻量活体 Spec 起步方案（Concliude-Lite，严控 4 份）

- **极简克制**：不引入 `inbox.md`、`docs/adr/`、`docs/archive/`、`docs/rules/`、`docs/templates/`、`PACKAGE.md` 或重型 `doc-check`，完全复用现有 `tests/architecture/spec-guard.test.ts`（索引双向校验 + 路径存在校验）。
- **Spec-with-Wave（JIT 随波落地）**：Wave 0–Wave 3 每波随代码落地 1 份，严控 **120–200 行/份**，**不设版本列与日期列**，统一采用固定 4 段极简骨架：
  1. `## 边界红线`
  2. `## 权威代码与测试锚点`
  3. `## 核心契约表`
  4. `## 变更决策与待偿债务`

| Spec 文件 | 首落波次 | 增量补全波次 | 覆盖域 |
| :--- | :--- | :--- | :--- |
| `docs/specs/runtime-packaging.md` | Wave 0 | Wave 2 / Wave 5 | `PLUGIN_IDENTITY`、7 包 DAG、TS 三分层、`RuntimeLayout`、静态包 `metafile`/AST 断言与 11 文件发行结构 |
| `docs/specs/kernel-store.md` | Wave 1 | Wave 3 | `overseer-v4.sqlite` 4 表 `STRICT` Schema、单事务 + `SAVEPOINT`、幂等锁、`unknown`/`release`、`recover()` 与盲审过滤 |
| `docs/specs/drivers.md` | Wave 2 | Wave 4 | `driver-registry`、公共 ACP、`agy-acp`/`codex-gpt`/`hermes-acp`、`worktrees`、`source-context`、会话归属与 `./probe` |
| `docs/specs/case-protocol.md` | Wave 3 | Wave 5 | `CasePlan`/`TurnContext`/`ReviewBasis`/`ExitEnvelope`、5 级仲裁、Salon 收敛、`ask_peer`、`ovsr-action`、`wait` 5 态与 13 字段错误分支 |

---

## 五、垂直切片分波计划（Wave 0–Wave 6）

### 5.1 测试分层与命令口径

- **5 层测试目录**：`tests/{architecture,unit,integration,system,live}` + `tests/support`（全部使用 Node 22 原生 `node:test` 直跑 `.ts`）。
- **4 档标准命令**（随 Wave 0 逐步接齐）：
  - `pnpm typecheck`：依次校验 `packages/protocol`、`tsconfig.node.json`、`packages/ui` 三套 TS 配置。
  - `pnpm test:portable`：`@ovsr/protocol` 与 `@ovsr/ui` 跨平台洁净纯单测（零 Node I/O 依赖）。
  - `pnpm test`：架构守卫 + 单元测试（`tests/{architecture,unit}`，日常快速检验）。
  - `pnpm test:all`：全量离线测试套件（`tests/{architecture,unit,integration,system}`，由 `test-hygiene` 强门禁排除 `tests/live/`；实机测试仅经 `scripts/live.ts --profile=next` 显式执行）。
- **测试与审阅纪律**：纯协议与判定逻辑一律下沉单测；跨进程测试仅打真实事故接缝；不对同一 diff 叠审。

### 5.2 分波 Checklist 与止损门禁

#### Wave 0 — 7 包骨架、TS 三分层、架构守卫与静态包最小闭环
- [x] 建立精确 7 个扁平私有 workspace 包骨架（`protocol`/`platform`/`store`/`drivers`/`sidecar`/`mcp`/`ui`）与仓根静态 `plugin/` 目录
- [x] 落地 TS 配置三分层（更新 `tsconfig.base.json` 去掉 `"types": ["node"]` 并禁 `preserveSymlinks`，新增 `packages/protocol/tsconfig.json`、`tsconfig.node.json`、`packages/ui/tsconfig.json`）及 4 档测试脚本
- [x] 落地 `tests/architecture` 守卫（包分层 DAG、`test-hygiene` 强排 `tests/live/`、生产与测试单文件硬上限 `≤ 800` 行、相对 `.ts` 后缀校验）
- [x] 实现单一身份配置 `PLUGIN_IDENTITY`（支持 `--profile=next` / `release`）、`RuntimeLayout`、最小 `scripts/build.ts`（含 `metafile` + 单次 AST 断言）与 `version.ts`
- [x] 随波首落 `docs/specs/runtime-packaging.md`、创建流式笔记 `docs/plan-rewrite-notes.md`，并同步更新 `AGENTS.md` 活体 Spec 索引
- **验收与必打穿接缝**：
  1. Node `>=22.18.0` 通过 `workspace:*` 跨包直跑 `.ts`；
  2. `packages/ui` 独立 `tsc`（零 `@types/node`）通过并产出最小 `dist/board.html`；
  3. 仓外零 `node_modules` 目录用 Node `>=22.13.0` 启动双静态 ESM（`run-mcp.mjs`、`run-sidecar.mjs`），且 `metafile` + AST 断言全过；
  4. `entry.ts` 导入零自启、真实 stdio 初始化、单飞互斥、错 `instanceId` 拒绝、无双启动，以及负向架构守卫自检（构造越界导入/超行文件确认被守卫拦截）。
- **止损 Gate 0**：以上 4 项硬验与 `pnpm typecheck && pnpm test:portable` 任意一项未过，不得进入 Wave 1。

#### Wave 1 — 切片 #1 `single` 闭环（真实账本 + IPC + 5 无头 MCP 核心）
- [ ] 在 `@ovsr/protocol`、`@ovsr/store`、`@ovsr/platform`、`@ovsr/sidecar`、`@ovsr/mcp` 贯通最小 `single` 垂直闭环（使用 FakeDriver + 真实 `overseer-v4.sqlite`）
- [ ] 实现 4 表 3 态 `STRICT` Schema（`user_version = 5`）、单 `BEGIN IMMEDIATE` 事务、跨端幂等、写锁与 `unknown`/`release`、`recover()`（调用 `@ovsr/protocol` 纯决策函数）
- [ ] 实现统一 `IpcClient`（含未投递重连一次、发后断线/超时严禁自动重投契约）、Sidecar HTTP IPC（原子排空 + 5m 空闲退出、`.done` 信号、锁）、8s 四阶段 `process-tree` 停稳
- [ ] 贯通 5 个无头 MCP 核心工具与 5 态 `wait` 链路
- [ ] 随波首落 `docs/specs/kernel-store.md`
- **验收与必打穿接缝**：`pnpm typecheck && pnpm test:all`；必打穿同检出双写 `BUSY`、跨端幂等重放与 `REQUEST_CONFLICT`、`stop` 预占定稿、崩溃 `recover()` 落 `unknown`（含 0 孤儿微窗口与两级 `pendingWakes`）+ 显式 `release`、8s 四阶段停稳 + `endTurnReceived` 锁存、防递归 + `instanceId` 拒收、`wait` 5 态。
- **止损 Gate 1**：任一账本原子性、锁、占位或停稳接缝失败，不得进入 Wave 2。

#### Wave 2 — 切片 #2 首个真实驱动 `agy-acp`、`worktrees` 与完整服务端静包
- [ ] 在 `@ovsr/drivers` 落地 `driver-registry`、公共 ACP 传输/会话/生命周期与首个真实驱动 `agy-acp`
- [ ] 落地 `worktrees`（原树重挂 + `scope` 裁剪）与唯一生产/测试共享 `source-context`（贯通 `entryPaths` 与 `imagePaths`）
- [ ] 补全完整服务端静态包构建与 `metafile` / AST 校验
- [ ] 随波首落 `docs/specs/drivers.md` 并更新 `docs/specs/runtime-packaging.md`
- **验收与必打穿接缝**：`pnpm typecheck && pnpm build && pnpm test:all`；必打穿可控 ACP 子进程与静态包单发全链路、`entryPaths` 进提示与 `imagePaths` 进图片块、`preStartBlocked` 退预算不降级 `session/new`、**真实 IPC 写请求发后断线/超时严禁自动重投**、8s 停稳与 `worktrees` `scope` 裁剪。
- **止损 Gate 2**：若出现隐式重投、路径未贯通或静态包泄漏，不得进入 Wave 3。

#### Wave 3 — 切片 #3 完整协作协议内核与盲审可见性
- [ ] 实现完整协作模式 `consult` / `review_loop` / `salon`、`SAVEPOINT` 局部回滚、唯一 `resolveResumePlan` 与消除 `fallbackPrepareCaseContext`
- [ ] 实现单一盲审可见性过滤（及历史隐藏 / 当前阻断拆分）、Review 5 级仲裁、`ReviewBasis` 三态与 `1 + reviewers.length` 配对预算
- [ ] 实现 `ovsr-action`、脱离父队列且支持父停级联的 `peer-mcp`、`ask_peer`、10 个 `overseer_query` 视图与 `case` 5 动作
- [ ] 随波首落 `docs/specs/case-protocol.md` 并更新 `docs/specs/kernel-store.md`
- **验收与必打穿接缝**：`pnpm typecheck && pnpm test:all`；必打穿盲审齐卷前全出口零泄漏与历史隐藏/当前阻断拆分、`SAVEPOINT` 故障注入、自主 `review_loop`（`I1→R1→I2→R2`、`rework_no_change` / `rework_outcome_missing`、`1+reviewers` 配对预算、`ReviewBasis` 三态）、`salon` 同轮全员 `complete` 收敛（顾问不计票、盲写轮不收敛）、`ask_peer` 深度 1 / 预扣 `N+1` / 返航 hold 与 `peer-mcp` 父停级联。
- **止损 Gate 3**：任一盲审泄漏、仲裁失真或 `SAVEPOINT` 状态撕裂未清零，不得进入 Wave 4。

#### Wave 4 — 切片 #4 三驱动齐平、会话规划与历史兼容读边界
- [ ] 在 `@ovsr/drivers` 补齐 `codex-gpt` 与 `hermes-acp`（三平级禁降档），实现 `./probe` 驱动握手探活
- [ ] 实现 `workers.json` v2 只读热加载与改绑重算、共享会话归属规划器与跨轮 `delta` 去重、AGY Wire `usageSummary`、只读 `doctor`（驱动探活由外部注入）
- [ ] 完善 `packages/protocol/src/legacy-compat.ts`（严格 `≤ 80` 行、仅 normalize-on-read）
- [ ] 随波补全 `docs/specs/drivers.md`
- **验收与必打穿接缝**：`pnpm typecheck && pnpm test:all`；必打穿 Codex 强制隔离轮红线 / `ephemeral` 三态 / `codexDefaultEphemeral` / `salon_blind` 持久种子 vs 重试临时 / `thread/resume` 遇 `external_thread_activity` 退预算不新开线程、Hermes 继承 home + 隔离变量 + `memoryKey` 互斥 + 缺 CLI 诚实报错、完整来源仅在实际投递后记账、Wire `usageSummary` 缺省不伪造 `0`、**4 类合成历史样本（v4 SQLite `user_version=5` + v1 `workers.json`）离线回归**。
- **止损 Gate 4**：任一三态退化、历史样本回归失败或 `legacy-compat.ts` 超 80 行，不得进入 Wave 5。

#### Wave 5 — 切片 #5 纯浏览器看板 UI、Desktop 增配与 11 文件完包
- [ ] 在 `@ovsr/ui` 实现零框架 DOM 看板（含 `board.css`，直连 `@ovsr/protocol/ui`，禁 `innerHTML`、禁 `node:*`、禁主持工具名）
- [ ] 补齐 Desktop 增配的其余 5 个 MCP 工具（合共 10 工具）、双游标分页、512 KiB 4 步裁剪与 13 字段错误透传
- [ ] 完成 11 文件纯静态单层插件包组装
- [ ] 随波补全 `docs/specs/runtime-packaging.md` 与 `docs/specs/case-protocol.md`
- **验收与必打穿接缝**：`pnpm typecheck && pnpm test:portable && pnpm build && pnpm test:all`；必打穿 `packages/ui` 独立 `tsc` 零 `@types/node`、`dist/board.html` `< 10 MiB` / 零 `innerHTML` / 零主持工具名、真实 Service → 看板投影 / 盲审隐藏 / 4 类 `data-exit-class` 与 `unresolvedRunIds`、`wait` 旧段 `superseded` 不串台与 13 字段错误透传。
- **止损 Gate 5**：任一浏览器隔离、盲审投影或 11 文件完包校验未过，不得进入 Wave 6。

#### Wave 6 — 发行流水线、隔离实机联调与 GA 切换审批
- [ ] 实现 `scripts/release.ts`：生成发布 ZIP + `.sha256` 并执行 `verifyReleaseArchive` 校验
- [ ] 实现 `scripts/live.ts --profile=next` 与 `tests/live/` 隔离实机联调（强校验 `PLUGIN_DATA` 绝不指向现役目录，临时目录限定 `%TEMP%\agy-overseer-next-worktrees`）
- [ ] 完成离线副本接管与可回退演练（排空 → 无未释放 `unknown` → 停旧 → 备份 → 切换 → 回退验证）
- [ ] 形成发布前诚实核查清单：实证现役插件目录与现役库零改动；涉及 Playwright / Chromium E2E 先申请提权；缺真实驱动条目诚实标为“未实测”；无法隔离验证条目诚实标为“待授权正式切换前实测”
- **止损 Gate 6（GA 切换人工审批点）**：须经用户/协调者明确授权后，方可切换正式 `PLUGIN_IDENTITY = agy-overseer` 执行停机接替；全部收尾回写所属域 Spec 后，按 Tier 2 纪律执行 `git rm docs/plan-rewrite.md docs/plan-rewrite-notes.md`。

---

## 六、本次落盘范围与下一波入口

- **本次仅落盘文件**：`docs/plan-rewrite.md`（本文件）。
- **未创建 / 未修改**：未修改 `AGENTS.md`、`README.md`、`package.json`、`tsconfig*.json`；未创建任何空壳 `docs/specs/*.md`、`docs/plan-rewrite-notes.md`、`packages/*` 或 `scripts/*`；未触碰原仓 `W:\dev\repos\agy-overseer` 或任何现役插件目录/数据。
- **下一波入口**：待用户/协调者确认启动 **Wave 0** 时，按 Tier 2 流程创建 `docs/plan-rewrite-notes.md` 与首份活体 Spec `docs/specs/runtime-packaging.md`，并同步更新 `AGENTS.md` 的「活体 Spec 索引」。
