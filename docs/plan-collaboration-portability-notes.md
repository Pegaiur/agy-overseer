# plan-collaboration-portability-notes

## 待跟进

- [x] [单盲计划评审 P2-1] `tests/support/fake-acp-worker.ts`（L351–365、397–430）：让 `session/resume` 共用 `session/new` 的 MCP 服务提取逻辑，并按 `result.outcome` 严格核验选项及拒绝后零子 Run（Wave 1.1 已清算）
- [x] [单盲计划评审 P2-2] `packages/mcp/src/validation-primitives.ts#assertOptionalStringArray`（L308–311）：在提前 `trim` 之前对原值校验控制字符，区分纯空白与合法含空格路径；保留 ACP 握手失败与非法图片 `preStartBlocked`（Wave 2.1 已清算）
- [x] [单盲计划评审 P2-3] `packages/sidecar/src/peer-inline.ts`（L213）：核对实探有效能力防止目录与实际轮内直连漂移；非 Git 子目录显式回溯复用 `tests/integration/w2a-rework-regressions.test.ts`（L339–374）驱动直连思路新建测试（Wave 2.2 已清算）
- [x] [单盲计划评审 P2-4] 高危测试文件容量守卫：`tests/unit/drivers/wave2-3-acp-hardening.test.ts`（792）、`tests/integration/inbox-cleanup-wave3.test.ts`（794）、`tests/unit/sidecar/wave1-runtime-hardening.test.ts`（784）与 `tests/integration/wave1-runtime-hardening.test.ts`（782）仅做就地语义调整，新场景统一新建测试文件（全波执行，Wave 1–3 全部严守）
- [x] [单盲计划评审 P2-5] `plugin/rules/AGENTS.md` 压缩保留 `scripts/build.ts#buildBundledRulesAgents` 与 `tests/system/gate6-release-and-takeover.test.ts`（L216–228）双通道标识约束；`plugin-surface-guard` 检查真实 `tools/list` 各分支字段；收尾清理 `docs/inbox.md` 中已完成的远程 `file://host/` 子项（Wave 3 已清算）

## 偏离与调整

- **Wave 2.2 既有测试对齐与容量控行**：
  - `tests/integration/v5-release-p0-regressions.test.ts`（P0-A2b 第 2 步）：原断言传入原仓根 `projectPath: repoA` 复挂子目录 worktree 时仍落回 `packages/ui`，现按契约 D 统一三态优先级同步拆验为显式传仓根落 `cwdRel='.'`（worktree 根）、省略路径回落 `lifecycle.cwdRel='packages/ui'`（worktree 子目录）；
  - `packages/sidecar/src/peer-inline.ts` 原为 793 行，将纯接口类型与 `isInlinePeerEffectiveCapable` 迁入 `packages/sidecar/src/peer-inline-helpers.ts` 并保持原处 re-export，将 `peer-inline.ts` 收敛至 763 行留足余量。

## 债务记录

- （如新增残债，附 `文件#符号` 锚点与偿还条件）

## 意外发现

- **Wave 1.1 实机抓包实证（2026-12-27，`--profile=next` 隔离目录 + `dummy-ovsr-peer.mjs` + 真实 `agy.exe acp`）**：
  - 真实 `agy.exe acp` 调用挂载的 `ovsr-peer/ask_peer` 时，`session/update(tool_call)` 与 `session/request_permission` **已完整发送形态 ① 闭合结构化身份**：
    - `toolCall.name === "call_mcp_tool"`
    - `toolCall.rawInput` 与 `toolCall.args` 均为闭合 `{ ServerName: "ovsr-peer", ToolName: "ask_peer", Arguments: { to, question } }` 且深度一致
    - `toolCall.title === "MCP Tool ask_peer"`
    - **`toolCall.kind === "execute"`**（关键根因！真实 AGY CLI 对所有 `call_mcp_tool` MCP 工具调用统一标为 `kind: "execute"`）
    - `options`: `[{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]`
  - **真根因定案**：现行 `packages/drivers/src/acp-permission.ts` 在进入形态 ① 校验前把 `execute` 列入 `FORBIDDEN_APPROVAL_TOOL_KINDS`，导致 100% 真实 `agy acp` 轮内 `ovsr-peer/ask_peer` 调用直接被拒收；修复仅对经严格闭合结构化校验的形态 ①（`name === 'call_mcp_tool'` + `ServerName === 'ovsr-peer'` + `ToolName === 'ask_peer'` + 闭合 `Arguments` + `args` 深度一致 + 已注入 `ovsr-peer`）放行 `kind === 'execute'`，仍严禁 `edit`/`delete`/`move`，且形态 ② 严禁仅凭 `title` 认证工具身份并继续禁 `execute`。
- **仓外 `--profile=next` 三场景隔离实机验收全绿（2026-12-27，独立 11 文件静包 + 独立临时 `pluginData` + 零 `AGENTS.md`/零 `docs/specs/` 外部空白 Git 仓）**：
  - **实机 3（仓外冷启动基线）**：空账本 `query(projects, compact, includeWorkers:true)` 返回 `projects: []` 且实探目录 `agy-acp(supportsImages=true, inlinePeer=true)` / `codex-gpt(supportsImages=false, inlinePeer=false)` 全绿；省路径报 `WORKSPACE_REQUIRED`；显式 `projectPath` 首单（`worker`/`agy-acp`，requested/observed `gemini-helium/high`）正常读取仓外 `src/pricing.ts` 完成。
  - **实机 2（P1 混排 `imagePaths`）**：`consult(independentReview:true)` 携带 `assets/badge.png` 混排 `agy-expert`（requested/observed `gemini-4-neon/xhigh`）+ `gpt-expert`（requested `null/null`、observed `gpt-6.3-astra/xhigh`）零拒收收敛（`consult_gathered`）；`m_agy` 实收图片附件回 `IMAGE_STATUS=ATTACHED`，`m_gpt` 自动剥离图片、落账 `deliveredOmittedImagePaths: ["assets/badge.png"]` 并诚实回 `IMAGE_STATUS=OMITTED`。
  - **实机 1（P0-1 + P0-2 `salon(blind_parallel)` + 真实 `agy-acp` 轮内直连顾问）**：首轮 `salon_blind` 中 `agy_seat` 与 `gpt_seat` 严守盲隔（`deliveredPeerGuide: false`）；次轮公开 `delta` 成功为 `agy_seat` 补注并落账 `deliveredPeerGuide: true`；真实 `agy.exe acp` 调用 `ovsr-peer/ask_peer` 获窄权限 `allow_once` 放行，成功拉起 `adv_seat`（`worker`）完成问答并原样回流顾问核验口令，全员非空产出零 `empty_output`，最终双席一致收敛 `salon_converged`（`gpt_seat` observed `gpt-6.3-astra/xhigh`）。
  - **零干扰只读 stat 核验**：现役 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`、现役 `overseer-v4.sqlite`、`~/.gemini/config/config.json`、`~/.hermes` 与 `%TEMP%\agy-overseer-data` 运行前后 stat 零变更；`host-readonly` 模式下外部 `codex` CLI 自身刷新 `~/.codex` 目录 `mtimeMs`（符合 `scripts/live.ts` 预期，OVSR 零写入 `~/.codex`）。

## 阻塞根因

- （若遇阻塞记录根因与处置）
