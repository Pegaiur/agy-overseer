# plan-error-communication
> 状态：施工中

## 目标与非目标

### 目标
为 `agy-overseer-next`（v5.3.0）正式建立一套**轻盈、单源、可演进**的**错误处理体系与跨边界通信架构**，将此前分散的止血补丁收敛为清晰契约与可独立迭代的底座，同时兼顾工程可维护性与新功能开发效率（不为架构而架构）：

1. **统一错误语义与规范 `reason` 注册表**：保持公开 11 错误码 + 封闭 14 字段 `McpErrorResultBranch` 不变，在内部增补 `DEADLINE_EXCEEDED`（HTTP `504` → `INTERNAL_ERROR`）与 `CANCELLED`（HTTP `409` → `STALE_CONTROL`）并在 W1 同步收口 `mapToPublicErrorCode` / `mapContractErrorToHttpStatus` / `defaultNextActionForError`；建立 `@ovsr/protocol` 单源规范 `reason` 注册表（`packages/protocol/src/reasons.ts`（拟新增），分离浏览器安全标签表与服务端元信息，零主持工具令牌）并向 `@ovsr/protocol/ui` 暴露安全标签查询；抽取共享停稳原因纯函数 `resolveUnsettledStopReason({ residualRisk, stopErrored })` 统一 Driver / Sidecar / Store 三层兜底词为 `residualRisk ?? (stopErrored ? 'stop_failed' : 'stop_proof_incomplete')`（保留业务原因诊断、不覆写上层已确定具体原因），补齐 `revision_mismatch` 与统一写侧 `unresolved_runs`。
2. **退出事实双契约单轨收敛（`ExitFact` → `ProtocolExitFact`）**：全写路径（`writes-settle.ts`、`writes-case-control.ts` 的 `pause`/`close`、`recoverTx`、`writes-advance.ts`、`writes-resume.ts`）在控制帖 `payload_json` 与 `receipt_json` 均停写旧 `exitFact`，唯一落盘 `exit: ProtocolExitFact`（顶层 3 键、`anchor` 8 白名单键）；`writes-settle.ts` 调整为先插 `delivery` / `question` 帖获取真实 Post ID，再装配 `ProtocolExitFact`；`computeProtocolSuggestedActions` / `buildProtocolExitEnvelope` 接收 `caseState`（闭案无未释放 `unknown` 恒返 `[]`，存在未释放 `unknown` 独立保留 `unresolvedRunIds` 且按闭案安全规则仅允许 `['release']`）；实时 Query / Wait / Board 全面单轨化（保留 `CaseStatusView.exit` 的 `exitClass`/`triggerRunId` 只读别名、`queryRequest` 历史回执原语义、及同 `ipcMajor` 旧 Sidecar 读边界转译）；`legacy-compat.ts` 原地替换旧函数保持严格 `<= 80` 行；清偿 `docs/specs/kernel-store.md` 既有待偿债务。
3. **跨边界传输与错误信封规范化**：新增 `packages/protocol/src/sidecar-error.ts`（拟新增）统一 Sidecar 错误编解码并透传内部 `retryable`（不扩公开 14 字段），收敛 MCP `-32000`/`-32001`/业务错至单源 14 字段投影与双份 `parse*Error`；明确区分单次 HTTP 读超时（保留 `SIDECAR_UNAVAILABLE` + `retryable: true`）与编排总截止（`DEADLINE_EXCEEDED` + `retryable: false`，覆盖 `peer-inline.ts` / `peer-inline-helpers.ts` 全部 6 处 `PEER_TIMEOUT` 与 Wait `DeadlineExceededError`）；将 `WRITE_UNCERTAIN` 公开投影统一为规范 `reason: 'write_uncertain'`（内部保留 `'aborted'` 等原始诊断），所有无可查 `requestId` 写操作（`/v1/peer-ask` 与 `open_scene`）严禁生成 `next: 'query_request'` 或 `'retry'`（含混合版本旧 Sidecar `reason` 兜底）；为 `stdio-transport.ts` 补齐单帧 4 MiB 护栏、区分输入 EOF（允许已受理请求完成回包）与输出关闭/错误、`handleMessage` `.catch`；落地 `wait`/`submit_wait` 有限瞬时 IPC 容错（在公开映射前判定原始传输错，终核严禁复用旧缓存）。
4. **驱动中性底座解耦与轻量诊断显性化**：抽取 `packages/platform/src/spawn-process.ts`（拟新增）统一 4 处受管子进程拉起（保留原 Windows/POSIX 转义语义，`agy-acp.ts` 保留 `spawnAgyProcess` 薄别名）；抽取 `packages/drivers/src/json-rpc-transport.ts`（拟新增）统一跨驱动 NDJSON JSON-RPC 传输（`acp-transport.ts` 保留薄重导出）；将 `performCodexReadOnlyThreadRead` 改为判别联合消除 `Object.assign(err, ...)` 且失败路径先保存停稳证据；新增轻量模块 `packages/sidecar/src/diagnostics-ring.ts`（拟新增，容量 N=16，仅存 `{ source, reason, count, lastAt }` 稳定结构，零原始 NDJSON/参数/自由异常串）承接无 Run 归属的后台静默失败并经 `GET /v1/health` 可选 `diagnostics` 暴露，同步收拢两套 `.done` 发射复用。
5. **UI 错误契约无损透传与异步竞态收敛**：`@ovsr/protocol/ui` 重导出 `McpErrorResultBranch` / `PublicErrorCode`；`ParsedToolResponse<T>` 升级为无损携带可选 `error?: Partial<McpErrorResultBranch>`（兼容 `errorCode`/`errorMessage` 及既有测试 mock 的精简 `{ code, message }` 对象，绝不误判为 `INVALID_RESPONSE`），仅复用现有提示区域消费高价值字段（`STALE_CONTROL` 细因、`BUSY` 冲突 ID、`stale_cursor` 清游标并清尾页标志/推分页代次重拉首屏、公开 `reason === 'write_uncertain'` 展示核实指引与可用 `requestId`）；`reason-labels.ts` 删除 4 张手写表直连 `@ovsr/protocol/ui`（保留展示域差异与 `formatDeliveryAttemptReason` 括号后缀）；`loadArtifactSlice` 以当前缓存槽加载对象身份作凭据（成功/失败均校验，`reset=true` 先保原正文待成功再替换）；`handleBootstrapResult` 补最小结构守卫（匹配 `board-service.ts` 精简返回）。

### 非目标（明确不做 / 降轻清单）
- **不做**公开 11 错误码扩容或破坏封闭 14 字段白名单；**不做**全仓参数校验 `reason` 全量打进浏览器包；**不改** `PEER_TIMEOUT`/`PARENT_STOPPED` 等既有公开线缆大小写。
- **不做** SQLite DDL 升级或存量控制帖 JSON 回写。
- **不做** `legacy-sidecar.ts` 并入 `IpcClient`、不做本地 IPC 通用重试/熔断框架、**不做** `readWorkersProbeTimeoutMsSync` mtime/size 缓存（保留按需热读，防止同长度改值遇粗粒度 mtime 碰撞诱发 MCP/Sidecar 预算漂移与 `WRITE_UNCERTAIN`）。
- **不做** `BaseStdioDriver` 抽象继承树、不做重型日志框架或磁盘日志轮转、**本轮不做**三驱动 `dispose()`（留交 `docs/inbox.md` 既有独立 P1 驱动生命周期专项）。
- **不做** Windows `.cmd`/`.bat` 转义治理（留交 `docs/inbox.md` 既有独立 P1 平台安全专项）。
- **不在 UI 中**新增弹窗/操作流或改动视觉布局，仅复用既有错误/状态提示区；不消费 `candidates`/`alternatives` 等主持工具专属字段；不改动 `packages/ui/src/index.ts` 精确 29 项纯 `.ts` 公开运行时导出；不误删 `docs/inbox.md` 中未实施的同条子项（如 Wait `summary`/`nextWait`/`kind:'request'`/`advisories` 对齐与 `mode`）。

---

## 核心协议与状态机契约表（输入 / 预期转移 / 禁止行为）

### 1. 错误码映射、停稳原因与写后安全契约
| 输入 / 触发场景 | 预期转移与输出契约 | 禁止行为 |
| :--- | :--- | :--- |
| 内部 `DEADLINE_EXCEEDED`（全部 6 处 `PEER_TIMEOUT`、Wait `query_timeout`/`final_verify_timeout`） | `mapToPublicErrorCode` → `INTERNAL_ERROR`；Sidecar HTTP → `504`；`retryable: false`；`defaultNextActionForError` → `'query_status'`（`peer-server` 同步按码+兼容 `reason` 禁 `'retry'`） | 严禁映射为 `SIDECAR_OFFLINE`；严禁给 `PEER_TIMEOUT` 返 `next: 'retry'`；严禁与 `IpcClient` 单次读超时混淆 |
| `IpcClient` 单次 HTTP 读超时 | 保留 `SIDECAR_UNAVAILABLE`（`retryable: true`），纳入 Wait 瞬时读错容错 | 严禁误标为 `DEADLINE_EXCEEDED` 致单次 5s 抖动提前终止长 Wait |
| 内部 `CANCELLED`（`AbortSignal` 取消保 `reason: 'aborted'`、`PARENT_STOPPED` 含 Store 两处、`PEER_CANCELLED`、`peer_client_disconnected`） | `mapToPublicErrorCode` → `STALE_CONTROL`；Sidecar HTTP → `409`；`defaultNextActionForError` → `'query_status'` | 严禁覆盖写后已投递产生的 `WRITE_UNCERTAIN`；严禁改动 `aborted` / `details.attempted` 契约 |
| 写后断线 / 写后超时 / 写后取消（`WRITE_UNCERTAIN`） | `mapToPublicErrorCode` → `INTERNAL_ERROR`；公开投影强制规范 `reason: 'write_uncertain'`（内部保留 `'aborted'` 等原始诊断）；`retryable: false`；有非空 `requestId` 时 `next: 'query_request'`，无真实 `requestId`（`/v1/peer-ask`、`open_scene`）时 `next: 'query_status'` | 严禁自动重投；严禁改写为 `PEER_TIMEOUT`；严禁对无 `requestId` 写操作返 `'query_request'` 或 `'retry'` |
| `expectedRevision` 冲突 / 同案未释放 `unknown` | 统一落 `STALE_CONTROL` + `reason: 'revision_mismatch'` 或 `reason: 'unresolved_runs'`（同步更新 `p0-settle-and-v43-migration.test.ts`） | 严禁缺失 `reason` 或继续新写 `unresolved_unknown_runs` |
| 三层停稳未闭环降级（`resolveUnsettledStopReason`） | 优先级：`residualRisk`（具体风险） > `stopErrored ? 'stop_failed' : 'stop_proof_incomplete'`；ACP 取消分支不绕过 `residualRisk`；Store 二次校验不覆写上层已确定具体原因，保留业务 `originalStatus`/`originalReason` | 严禁继续新写 `process_exit_unverified` / `unsettled_process`；严禁在无 `stopError` 时误落 `stop_failed` |

### 2. 退出事实单轨契约（`ProtocolExitFact`）
| 输入 / 触发场景 | 预期转移与输出契约 | 禁止行为 |
| :--- | :--- | :--- |
| 新写任意退出控制帖（`single` 首段/恢复段、`pause`/`close`、`recoverTx`、多成员推进/恢复） | `writes-settle.ts` 先插 `delivery`/`question` 帖拿到真实 ID，再装配唯一 `exit: ProtocolExitFact`（`payload_json` 与 `receipt_json` 均停写旧 `exitFact`）；`single` 首段 `anchor.stage = 'single'` 关联 `sourceRunId`、有效交付 `deliveryPostId`、合法 `ask_human` 的 `questionPostIds` & `askerMemberIds`；`stoppedDuringSettlement` 落外围 `payload`；`closeCaseTx` 同 `pauseCaseTx` 用 `resolveLatestCaseTurnStage` | 严禁新写旧 `exitFact`；严禁丢失 `question` `lastInsertRowid`；严禁把正文/路径/预览/问题文本写入 `exit` 或 `anchor` |
| 实时 Query / Wait / Board 投影（`computeProtocolSuggestedActions` / `buildProtocolExitEnvelope`） | 接收 `caseState?: CaseState`：`caseState === 'closed'` 且 `unresolvedRunIds.length === 0` 恒返 `suggestedActions: []`，若已闭案但有未释放 `unknown` 则保留 `unresolvedRunIds` 且仅返 `['release']`；`CaseStatusView.exit` 保留 `exitClass`/`triggerRunId` 只读别名；`WaitCompactExit` 在 `actions.length === 0` 时沿用省略 `suggestedActions` 键，同 `ipcMajor` 旧 Sidecar 读边界转译旧 `exitClass`/缺锚点/字符串锚点/`retry -> resume`/剔 `query_detail` | 严禁仅凭 `class === 'converged'` 清空动作；严禁破坏 `queryRequest` 历史回执原样只读与 512 KiB 裁剪规则 |
| 历史存量库（含 v4.3.0 迁移、旧 `exitFact` 或无退出帖 `closed` 兜底） | `store/exit-control-read.ts` + `protocol/legacy-compat.ts`（原地以 `upgradeLegacyExitFactToProtocol` 替代 `normalizeLegacyWaitingExit`，净减行严守 `<= 80` 行）在读边界升格为 `ProtocolExitFact` | 严禁改表结构 DDL 或批量回写存量 JSON；严禁突破 `legacy-compat.ts` 80 行硬上限 |

### 3. 传输、stdio 关闭语义、Wait 瞬时容错与轻量诊断契约
| 输入 / 触发场景 | 预期转移与输出契约 | 禁止行为 |
| :--- | :--- | :--- |
| MCP 出口与 Sidecar 错误编解码 | `protocol/sidecar-error.ts`（拟新增）统一编解码 `{ code, message, reason?, retryable?, details? }`（`retryable` 限于内部/Sidecar 信封，公开 14 字段不变）；协议错留 `-32700`/`-3260x`；业务错、`-32001`、`-32000` 统一输出封闭 14 字段 `McpErrorResultBranch` | 严禁在 `-32000` 裸泄 `details`；严禁主 MCP 与 `peer-server` 重复手写解析 |
| `stdio-transport` 输入 EOF vs 输出关闭 & 4 MiB 单帧护栏 | 区分 `inputEnded`（输入 `end`：停止读新帧、清理 `roots/list` 等待者，**允许已受理请求完成回包**）与 `outputClosed`/`close()`（输出 `error`/`close` 或显式关闭：禁止再写）；单帧上限 `4 MiB`（NDJSON 超限进 `discardingOversizedLine` 跳至下个 `\n` 回单错，`Content-Length` 帧头 `> 8 KiB` 关闭防失步、正文 `> 4 MiB` 拒收并跳过或关闭）；`handleMessage` `.catch()` 有合法 `id` 回 `-32603`、通知静默收口 | 严禁输入 EOF 直接丢弃已受理写请求响应；严禁无上限 `Buffer.concat` 或未捕获 rejection |
| `wait`/`submit_wait` 瞬时 IPC 读错（`isTransientWaitReadError`） | **公开映射前**判定原始传输错：仅放行 `SIDECAR_OFFLINE`、`SIDECAR_UNAVAILABLE`（`reason !== 'aborted'`）、`INSTANCE_MISMATCH` 或 `retryable === true` 传输错；排除 `SIDECAR_PROTOCOL`/`DEADLINE_EXCEEDED`/`DeadlineExceededError`/`CANCELLED`/`NOT_FOUND`/`INVALID_INPUT`/`UNSUPPORTED`/`future_segment`。入口重读先于 `lockedError` 锁存；轮询期保 `pending` 不提前满足 `any`；终核预算内至多补 1 次权威读（仍败落 `error`），`submit_wait` 辅助回执查询失败保留已确认提交事实并缺省未核实实时字段 | 严禁终核复用旧缓存；严禁对写操作重投；严禁吞确定性错误或总截止超时 |
| 驱动底座与 Sidecar 轻量诊断环 | `platform/spawn-process.ts`（拟新增）+ `drivers/json-rpc-transport.ts`（拟新增）；Codex 回读判别联合先存 `stopEvidence` 再判成败；`sidecar/diagnostics-ring.ts`（拟新增，容量 16）仅记录 `{ source, reason, count, lastAt }` 稳定结构（零原始 NDJSON/参数/异常消息，仅记真正静默黑洞，不记高频活动节流），经 `GET /v1/health` 可选 `diagnostics` 暴露 | 严禁向 `stdout` 打印；严禁在诊断环写入路径/凭据/正文；严禁改变 8s 停稳与 `onResponse` 同步锁存 |
| UI 无损解包、切片竞态与游标失效 | `ParsedToolResponse<T>.error?: Partial<McpErrorResultBranch>` 兼容精简 mock 对象；`loadArtifactSlice` 以当前缓存槽加载对象身份为凭据（成功/失败均核验，`reset=true` 保原正文至替换成功）；`stale_cursor` 同步清游标与对应侧尾页标志、推进分页代次并刷首屏；`handleBootstrapResult` 验收 `board-service.ts` 真实精简结构 | 严禁引入 `node:*`、`HOST_ONLY_TOOL_NAMES`、`sendMessage` 或改动 `packages/ui/src/index.ts` 29 项公开导出 |

---

## 容量预检与单文件落位策略（硬上限 `<= 800` 行，`legacy-compat.ts <= 80` 行）
- `packages/protocol/src/legacy-compat.ts`（现 78/80）：W2 用 `upgradeLegacyExitFactToProtocol` 原地替代 `normalizeLegacyWaitingExit`，净减行稳守 `<= 80`；
- `packages/store/src/writes-resume-context.ts`（现 795/800）：W2 仅精简旧 `w1` 分支（净减行）；
- `packages/sidecar/src/peer-inline.ts`（现 793/800）：W3 仅原地替换错误码常量（零增行）；
- `packages/platform/src/ipc.ts`（现 788/800）：W3 委托 `sidecar-error.ts` 解析并保持净零或微减；
- `packages/mcp/src/entry.ts`（现 776/800）：W3 删除 `parseSidecarErrorFromBody` 净释 ~20 行；
- `packages/drivers/src/codex-gpt-session.ts`（现 793/800）：W4 改用判别联合并精简回读包装（净减行）；
- Sidecar 诊断环独立落 `packages/sidecar/src/diagnostics-ring.ts`（拟新增，~50 行），不内联塞入 `http-server.ts`/`case-engine.ts`。

---

## 分波清单

- [x] **Wave 1 · 错误语义、单源原因字典与停稳兜底词统一**
  - **目标**：在 `errors.ts` 增补内部 `DEADLINE_EXCEEDED`/`CANCELLED` 并同步补齐 `mapToPublicErrorCode`、`http-server.ts#mapContractErrorToHttpStatus`（504/409）与 `validation-primitives.ts#defaultNextActionForError`（含 `WRITE_UNCERTAIN` 有无 `requestId` 分流）；新建 `packages/protocol/src/reasons.ts`（拟新增，分离浏览器安全标签表与服务端集合，全文件零 `HOST_ONLY_TOOL_NAMES` 令牌）及共享停稳函数 `resolveUnsettledStopReason`；统一 Driver / Sidecar / Store 三层停稳原因优先级（覆盖 `run-runtime-state.ts`、ACP 取消分支不跳过 `residualRisk`、Store 不覆写上层具体原因）；补齐 `revision_mismatch` 与统一写侧 `unresolved_runs`（同步更新 `p0-settle-and-v43-migration.test.ts`）；在 `@ovsr/protocol/ui` 暴露安全原因标签查询；同步更新 `docs/specs/kernel-store.md` 与 `docs/specs/drivers.md`。
  - **核心改动文件**：`packages/protocol/src/errors.ts`、`packages/protocol/src/reasons.ts`（拟新增）、`packages/protocol/src/index.ts`、`packages/protocol/src/ui.ts`、`packages/protocol/src/exit-boundary.ts`、`packages/sidecar/src/http-server.ts`、`packages/mcp/src/validation-primitives.ts`、`packages/drivers/src/acp-lifecycle-helpers.ts`、`packages/drivers/src/codex-gpt-outcome.ts`、`packages/sidecar/src/settlement-diagnostics.ts`、`packages/sidecar/src/run-runtime-state.ts`、`packages/store/src/writes-primitives.ts`、`packages/store/src/writes-control.ts`、`packages/store/src/writes-case-control.ts`、`packages/store/src/writes-resume.ts`、`packages/store/src/writes-case-multi.ts`、`tests/integration/p0-settle-and-v43-migration.test.ts`、对应单测与 Spec。
  - **定向验证**：`node --test tests/unit/protocol/protocol-w1a.test.ts tests/unit/sidecar/wave1-runtime-hardening.test.ts tests/unit/drivers/codex-gpt-outcome.test.ts tests/integration/p0-settle-and-v43-migration.test.ts` + 共同门禁。

- [x] **Wave 2 · 退出事实双契约单轨收敛（`ExitFact` → `ProtocolExitFact`）**
  - **目标**：全写路径（`writes-settle.ts` 调整写序先插 `delivery`/`question` 拿真实 ID、`writes-case-control.ts`、`writes-advance.ts`、`case-advance-single.ts`、`recoverTx`）在 `payload_json` 与 `receipt_json` 均停写旧 `exitFact` 单轨落 `exit: ProtocolExitFact`；`decideSingleSettlement` 与 `ports.ts` 切换至 `ProtocolExitFact` / `ProtocolExitEnvelope`；`computeProtocolSuggestedActions` / `buildProtocolExitEnvelope` 接收 `caseState`（闭案无未释放 `unknown` 恒返 `[]`，闭案有未释放 `unknown` 保留 `unresolvedRunIds` 且仅返 `['release']`）；`legacy-compat.ts` 原地替换旧升格函数稳守 `<= 80` 行；清理 `domain.ts` 旧构造器与 `queries.ts`/`board-exit-projection.ts`/`wait-validate.ts` 双轨代码（保留同 `ipcMajor` 旧 Sidecar 读边界转译、`queryRequest` 原始回执与 `CaseStatusView.exit` 只读别名）；更新相关断言、活体 Spec 及 `docs/inbox.md` 对应已完成子项。
  - **核心改动文件**：`packages/protocol/src/index.ts`、`packages/protocol/src/domain.ts`、`packages/protocol/src/settlement.ts`、`packages/protocol/src/exit-boundary.ts`、`packages/protocol/src/legacy-compat.ts`、`packages/protocol/src/ports.ts`、`packages/protocol/src/wait.ts`、`packages/store/src/writes-settle.ts`、`packages/store/src/writes-advance.ts`、`packages/store/src/writes-case-control.ts`、`packages/store/src/exit-control-read.ts`、`packages/store/src/writes-resume-context.ts`、`packages/store/src/queries.ts`、`packages/store/src/queries-types.ts`、`packages/store/src/board-exit-projection.ts`、`packages/sidecar/src/case-advance-single.ts`、`packages/mcp/src/wait-validate.ts`、对应测试与 Spec。
  - **定向验证**：`node --test tests/unit/protocol/protocol-w1a.test.ts tests/unit/protocol/w3a-rework-regressions.test.ts tests/unit/store/store-w1a.test.ts tests/integration/gate4-legacy-compat.test.ts tests/integration/p0-settle-and-v43-migration.test.ts tests/integration/board-exit-projection.test.ts tests/unit/mcp/wait-and-mcp.test.ts` + 共同门禁 + 单独核验 `legacy-compat.ts <= 80` 行。

- [x] **Wave 3 · 跨边界编解码、MCP 出口统一与 stdio / Wait / Peer 加固**
  - **目标**：新建 `packages/protocol/src/sidecar-error.ts`（拟新增）统一 Sidecar 错误编解码透传内部 `retryable`；收口 MCP `-32000`/`-32001`/业务错至单源 14 字段投影并删双份 `parse*Error`；将 6 处 `PEER_TIMEOUT` 全量迁至 `DEADLINE_EXCEEDED`（HTTP 504），将 `AbortSignal` 与 Store 两处 `PARENT_STOPPED` 迁至 `CANCELLED`（保 `reason: 'aborted'` 与 `details.attempted`）；统一公开写后不确定规范 `reason: 'write_uncertain'`，确保 `/v1/peer-ask` 与 `open_scene` 等无 `requestId` 写操作及混合版本旧 Sidecar 均禁生成 `'query_request'`/`'retry'`；补齐 `stdio-transport.ts` 输入 EOF 允许已受理请求回包、输出关闭/错误收尾、4 MiB 单帧护栏与 `handleMessage` `.catch`；落地 `wait`/`submit_wait` 公开映射前原始传输错识别与有限瞬时容错（终核禁旧缓存，辅助回执失败保已确认提交事实）；保持 `probe-config.ts` 按需热读与 `legacy-sidecar.ts` 独立；同步更新测试、Spec 与 `docs/inbox.md` 已清子项。
  - **核心改动文件**：`packages/protocol/src/sidecar-error.ts`（拟新增）、`packages/protocol/src/index.ts`、`packages/platform/src/ipc.ts`、`packages/store/src/writes-case-reserve.ts`、`packages/sidecar/src/http-server.ts`、`packages/sidecar/src/peer-inline.ts`、`packages/sidecar/src/peer-inline-helpers.ts`、`packages/mcp/src/entry.ts`、`packages/mcp/src/peer-server.ts`、`packages/mcp/src/validation-primitives.ts`、`packages/mcp/src/sidecar-launcher.ts`、`packages/mcp/src/stdio-transport.ts`、`packages/mcp/src/wait-validate.ts`、`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/submit-wait.ts`、`packages/mcp/src/wait-projection.ts`、对应测试与 Spec。
  - **定向验证**：`node --test tests/unit/platform/platform-w1a.test.ts tests/unit/mcp/wait-and-mcp.test.ts tests/unit/mcp/w5a-submit-wait-budget.test.ts tests/integration/worker-communication-hardening.test.ts tests/system/gate3-peer-mcp-and-bundle.test.ts` + 共同门禁 + `pnpm run build`。

- [x] **Wave 4 · 驱动中性底座解耦与轻量诊断显性化**
  - **目标**：抽取 `packages/platform/src/spawn-process.ts`（拟新增）统一 4 处受管子进程拉起（`agy-acp.ts` 保留 `spawnAgyProcess` 薄别名）；抽取 `packages/drivers/src/json-rpc-transport.ts`（拟新增）统一跨驱动 NDJSON JSON-RPC 传输（同步捕获请求钩子抛错、保持 `onResponse` 同步执行、`acp-transport.ts` 保留薄重导出）；将 `performCodexReadOnlyThreadRead` 改为判别联合并在 `codex-gpt-session.ts` 先保存停稳证据再判成败；新建 `packages/sidecar/src/diagnostics-ring.ts`（拟新增，N=16，仅存 `{ source, reason, count, lastAt }`）承接无 Run 后台静默失败并经 `GET /v1/health` 可选 `diagnostics` 暴露，同步复用两套 `.done` 发射与 Run 内传输告警；同步更新 Spec。
  - **核心改动文件**：`packages/platform/src/spawn-process.ts`（拟新增）、`packages/platform/src/index.ts`、`packages/platform/src/ipc.ts`、`packages/drivers/src/json-rpc-transport.ts`（拟新增）、`packages/drivers/src/acp-transport.ts`、`packages/drivers/src/acp-lifecycle.ts`、`packages/drivers/src/acp-lifecycle-helpers.ts`、`packages/drivers/src/agy-acp.ts`、`packages/drivers/src/codex-gpt.ts`、`packages/drivers/src/codex-gpt-connection.ts`、`packages/drivers/src/codex-gpt-session.ts`、`packages/drivers/src/hermes-acp.ts`、`packages/drivers/src/worktree-git-exec.ts`、`packages/sidecar/src/diagnostics-ring.ts`（拟新增）、`packages/sidecar/src/case-engine.ts`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/engine-helpers.ts`、`packages/sidecar/src/http-server.ts`、`packages/sidecar/src/entry.ts`、对应测试与 Spec。
  - **定向验证**：`node --test tests/unit/drivers/acp-core-and-images.test.ts tests/unit/drivers/wave2-3-acp-hardening.test.ts tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts tests/unit/drivers/acp-rework3-regressions.test.ts tests/integration/w4a-codex-gpt.test.ts tests/integration/worker-comm-codex-deadline.test.ts tests/integration/gate2-sidecar-drivers.test.ts tests/integration/w2a-worktrees.test.ts tests/unit/sidecar/case-engine.test.ts` + 共同门禁 + `pnpm run build`。

- [ ] **Wave 5 · UI 无损错误透传、单源原因字典与异步竞态收口**
  - **目标**：`@ovsr/protocol/ui` 从叶模块重导出 `McpErrorResultBranch`/`PublicErrorCode`；`ParsedToolResponse<T>` 无损透传可选 `error?: Partial<McpErrorResultBranch>`（兼容旧字段与精简测试 mock），复用现有错误/状态提示区精准消费 `STALE_CONTROL` 细因、`BUSY` 冲突 ID、`stale_cursor`（同步清游标、清对应尾页标志、推分页代次并刷首屏）及公开 `reason === 'write_uncertain'` 核实指引；`reason-labels.ts` 删除 4 张手写表直连 `@ovsr/protocol/ui`（保留展示域差异与 `formatDeliveryAttemptReason` 括号后缀）；`loadArtifactSlice` 以缓存槽加载对象身份作请求凭据（成功/失败均校验，`reset=true` 保原正文至替换成功）；`handleBootstrapResult` 补结构守卫适配 `board-service.ts` 精简返回；同步更新 Spec 与 `docs/inbox.md` 已清子项。
  - **核心改动文件**：`packages/protocol/src/ui.ts`、`packages/ui/src/controller.ts`、`packages/ui/src/controller-detail.ts`、`packages/ui/src/controller-actions.ts`、`packages/ui/src/controller-ui-actions.ts`、`packages/ui/src/reason-labels.ts`、`packages/ui/src/review-basis.ts`、对应测试与 Spec。
  - **定向验证**：`pnpm run test:portable` + `node --test tests/unit/ui/board-snapshot.test.ts tests/unit/ui/board-state-and-cards.test.ts tests/unit/ui/board-polling-wave3.test.ts tests/unit/ui/board-rework2-regressions.test.ts tests/unit/ui/board-settle-clarity.test.ts tests/unit/ui/rpc-queue.test.ts tests/integration/ui-react-board.test.ts tests/integration/ui-react-wave4-hardening.test.ts tests/integration/gate5-board-ui-and-projection.test.ts` + 共同门禁 + `pnpm run build` + `tests/system/gate5-bundle-11files.test.ts`。

---

## 验收标准

### 自动验证（每波必跑，收尾全绿）
- `pnpm run typecheck`（三分层 `tsc --noEmit` 零错误）
- `pnpm run version:check`（版本同步与规范键校验通过）
- `pnpm run test:spec`（活体 Spec 索引、活动 Plan/Notes、路径与链接双向守卫通过）
- 单文件硬上限核验：`pnpm run check:capacity`（非阻塞余量检查）+ 显式断言变更文件 `<= 800` 行与 `packages/protocol/src/legacy-compat.ts <= 80` 行
- `pnpm run test:all`（`architecture` + `unit` + `integration` + `system` 全量离线测试通过，零跳过；其中 `tests/system/gate5-bundle-11files.test.ts` 覆盖压缩发行包 `dist/board.html <= 900 KiB` 与 11 文件单层包 AST 门禁）
- `pnpm run build`（W3/W4/W5 与最终收尾执行：静态包构建与隔离守卫通过）
- 每波落地后独立盲审通过，且每波均以中文 Conventional Commits 独立提交在 `plan/error-communication` 分支。

### 人工确认（无布局改动，可选复核）
- 本轮 UI 仅复用现有错误/状态提示区域展示结构化信息，不新增交互流、不改动看板布局或信息架构，不触发 UI 原型预审；收尾后用户可按需抽查 `plan/error-communication` 分支提交历史、活体 Spec 文末架构决策摘要与 `docs/inbox.md` 精确清理项，再决定是否合入 `next` 与发版。
