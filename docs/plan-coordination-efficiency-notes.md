# plan-coordination-efficiency-notes

## 待跟进
- 无

## 偏离与调整
- **方案单盲审吸收（`gpt-expert` / `case-3a4ed757`，实跑 `gpt-6.3-astra / xhigh`）**：
  - 吸收 P1-1：契约 1 补齐 `review_loop` 继承生产阶段只读续谈（`stage = 'rework' | 'implement'` + `effectiveAccess = 'read'`），明确 `isInlineChild` → `ask_reply` → `stage`/`effectiveAccess` 优先分流与只读导语/合法围栏契约（对齐 `ovsr-action-validate.ts:241-255`）；
  - 吸收 P1-2：契约 4 明确双锚点选卷优先级（真实齐卷 `broadcastPostId` 优先于 `deliveryPostId`，覆盖 `stage = 'rework'` 自动预留返工失败回滚与 `single` 恢复后进入正式 `review`）；
  - 吸收 P1-3：契约 4 明确历史缺 `postId`/`runId`/`sourceRunId` 时省略不可表达选卷（绝不伪造 ID 或返空数组 `[]`），交付资格统一复用 `legacy-payloads.ts#isEffectiveDeliveryPayload`；
  - 吸收 P1-4：`wait-budget.ts` Step 1 与 Step 2 共享剥离 `selectedReports`/`executionSummary`，防止 Step 2 从原始 `output.items` 独立构造时复活已剥离字段并击穿至 Step 3；
  - 吸收 P2：`close.reason` 精确表述去首尾空白 + 拒内部空白与控制字符、`resume.reason` 仅去首尾空白、旧段隔离限定于 `WaitItem`（保留 `submit-wait.ts` 实时 `receipt` 语义）、`wait-and-mcp.test.ts:355` 对齐 `mode: 'any', timeoutSec: 1`。

## 债务记录
- 暂缓项保持在 `docs/inbox.md` 原位：`submit_wait` 顶层 `mode`、`projects.sessionRoot`、`case_detail` 省参投影评估、Codex `observed` 对象态摘要观察债；Wait 短报告正文内联与 `detail(projection:"compact")` 明确暂缓/不开放。

## 意外发现
- 主仓 `W:\dev\repos\agy-overseer-next`（`next`）存在兄弟会话 `c25003d7` 的 4 处未提交看板泳道改动（含 `docs/specs/case-protocol.md`），经用户授权后改在独立工作树 `W:\dev\temp\agy-overseer-next-wt-coordination-efficiency`（分支 `plan/coordination-efficiency`）全隔离推进。

## 阻塞根因
- 无
