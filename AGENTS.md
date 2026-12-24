# AGY Overseer — 项目代理指南

## 项目定位

**AGY Overseer（OVSR）v5** 是面向 **Antigravity Desktop App** 的多代理异构协作插件的 7 包 TypeScript workspace 净室实现（`Pegaiur/agy-overseer`）。

- **技术栈基线**：
  - 开发 / CI：Node.js `>=22.18.0`（原生 Type Stripping 免构建直跑 `.ts` + `node:test`）、pnpm workspace、`typescript >=5.8`（`tsc --noEmit`）
  - 终端用户发行包：11 文件纯静态单层插件包、服务端运行期零 `node_modules`（仅依赖 `node:*`）、终端用户运行基线 Node.js `>=22.13.0`

## 核心红线

1. **中文注释与提交**：代码注释、文档与 Git 提交信息默认使用中文（Conventional Commits）。
2. **并行零干扰红线**：开发与测试一律使用独立隔离目录与 `next` profile，严禁覆写 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`，严禁干扰现役 Sidecar 或读写现役 `overseer-v4.sqlite`；严禁修改 `~/.codex` 或 `~/.gemini/config/config.json`。
3. **敏感信息脱敏**：绝不读取或打印 `~/.codex/auth.json`、任何 API Key 或 `ANTIGRAVITY_CSRF_TOKEN` 原值；严禁在仓内代码、测试或发行产物中泄漏个人本机绝对路径。
4. **纯竞态内核**：目录访问、文件读写与工具审批归宿主 Harness；OVSR 仅守并发竞态、状态真实性、防递归与本地 IPC 防串台。
5. **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。
6. **TypeScript 原生擦除与单文件纪律**：
   - 启用 `strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`allowImportingTsExtensions`；
   - 禁 `enum`、参数属性、运行期 `namespace` 与自定义路径别名；相对导入一律写磁盘真实 `.ts` 后缀；
   - 浏览器 UI 代码（`packages/ui`）使用独立浏览器 `tsconfig`（`types: []`，禁隐式 `@types/node` 泄漏）；
   - 生产与测试单文件硬上限 `<= 800` 行。

## 活体 Spec 索引

> 采用 **Concliude-Lite 轻量活体 Spec**（先轻后重，不够再加）。3 列常青表**不设版本列与日期列**，避免双写漂移；本表与 `docs/specs/*.md` 由 [spec-guard.test.ts](tests/architecture/spec-guard.test.ts) 双向校验。
> Spec 内用路径与符号锚定替代整段代码拷贝（如 `packages/protocol/src/case-plan.ts#compileCasePlan`），重大架构决策记入所属 Spec 文末 `## 变更决策与待偿债务`。

| Spec | 覆盖范围 | 何时必读 |
| :--- | :--- | :--- |
| [runtime-packaging.md](docs/specs/runtime-packaging.md) | `PLUGIN_IDENTITY`、7 包 DAG、TS 三分层、`RuntimeLayout`、双入口零自启与静态包 `metafile`/AST 断言 | 修改包拆分、`tsconfig`、路径布局、IPC 身份隔离、构建打包或架构守卫前必读 |
| [kernel-store.md](docs/specs/kernel-store.md) | 协议核心、`overseer-v4.sqlite` 4 表 `STRICT` Schema、单事务写路径、`unknown`/`release`、`recover()`、8s 停稳与环境清洗 | 修改错误码/意图/结算决策、SQLite Schema/事务/锁、崩溃恢复、进程树停稳或 `.done` 信号前必读 |
| [drivers.md](docs/specs/drivers.md) | 驱动注册表、公共 ACP、`agy-acp`、图片/Wire 用量、`worktrees`/`ReviewBasis` 三态、统一 `source-context` 与投递记账 | 修改驱动能力/ACP 协议、`agy-acp`、`worktrees`、`source-context` 或 Sidecar 派发装配前必读 |
| [case-protocol.md](docs/specs/case-protocol.md) | 4 模板状态机、`TurnContext`、`ReviewBasis` 三态、Review 5 级仲裁、Salon 收敛、`ovsr-action`/`ask_peer`/`peer-mcp`、`resolveResumePlan` 与 5 动作/10 视图 | 修改多代理协作状态机、盲审过滤、`ovsr-action`、轮内 `peer-mcp`、`overseer_case` 或 `overseer_query` 前必读 |

## 轻量文档准入（Tier 0 / 1 / 2）

- **Tier 0 · 日常小修**（单模块 bugfix / 补测试）：**零文档仪式**，不改 Spec、不建 `plan/notes`。
- **Tier 1 · 单波契约改动**：同提交更新对应 1 份域 Spec，并全查所有同类消费点。
- **Tier 2 · 多波跨层改造**：创建 `docs/plan-<topic>.md` 与流式笔记 `docs/plan-<topic>-notes.md`；完工回写所属域 Spec 后 `git rm` 二者（确未清偿的活跃残债附位置锚点与偿还条件迁入对应 Spec 文末 `## 变更决策与待偿债务`，清偿即删行）。

```markdown
<!-- Tier 2 plan/notes 最小骨架（按需选用） -->
# plan-<topic>
- 目标与范围 / 验收标准 / 分波清单（checkbox）

# plan-<topic>-notes（仅 4 段，流式追加，完工回写 Spec 后 git rm）
## 偏离与调整
## 债务记录（文件#符号 + 偿还条件）
## 意外发现
## 阻塞根因
```

## 目录结构

```text
agy-overseer/
├── AGENTS.md                 # 本文件（核心红线 + 活体 Spec 索引 + 轻量准入）
├── README.md / README.zh-CN.md / INSTALL.md / CHANGELOG.md / CONTRIBUTING.md / SECURITY.md
├── LICENSE / NOTICE          # MIT 许可证与第三方内联依赖声明
├── package.json              # 根 pnpm workspace 配置与校验脚本
├── pnpm-workspace.yaml       # packages/* 工作区声明
├── tsconfig.base.json / tsconfig.node.json / tsconfig.json
├── .github/                  # CI、Release 工作流与 Issue/PR 模板
├── docs/specs/               # 4 份活体域 Spec（与本表双向守卫）
├── plugin/                   # 插件静态源资产（plugin.json / mcp_config.json / rules / skills）
├── packages/                 # 7 包单向 DAG workspace
│   ├── protocol/             # @ovsr/protocol（零 node:* / 零 DOM；含 ./ui 与 ./tools）
│   ├── platform/             # @ovsr/platform（路径/进程树/IPC/CLI 探测/doctor）
│   ├── store/                # @ovsr/store（动态 node:sqlite、4 表 STRICT 账本与迁移）
│   ├── drivers/              # @ovsr/drivers（agy-acp / codex-gpt / hermes-acp / worktrees / source-context）
│   ├── sidecar/              # @ovsr/sidecar（CaseEngine / SidecarService / peer-inline / entry & bin）
│   ├── mcp/                  # @ovsr/mcp（stdio MCP Server / wait / submit_wait / peer-server / entry & bin）
│   └── ui/                   # @ovsr/ui（8+1 纯浏览器零框架看板，独立 browser tsconfig）
├── scripts/                  # build.ts / release.ts / version.ts / zip.ts / live.ts / replica-audit.ts / takeover-rehearsal.ts
└── tests/                    # architecture / unit / integration / system / live / support
```

## 常用验证命令

```bash
pnpm run typecheck      # 三分层 tsc --noEmit 全仓类型检查
pnpm run version:check  # 根/协议/7 子包/plugin.json 版本同步与规范键校验
pnpm run test:spec      # 仅运行 Spec 索引与路径守卫
pnpm run test:portable  # 跨平台纯逻辑单测（protocol + ui）
pnpm test               # 架构守卫 + 全部单元测试（离线）
pnpm run test:all       # 全量离线测试（architecture + unit + integration + system）
pnpm run build          # 静态打包双运行入口、board.html 与 11 文件单层包（默认 next）
pnpm run release        # 组装并严格校验 release 发行 ZIP 与 .sha256（dist/release/）
pnpm run live           # 隔离实机联调（仅 --profile=next，独立于离线 CI）
```
