# plan-p0-settle-high-roi-notes

## 待跟进

- 全部清空（3 路并行 1v1 盲审全部核实闭环：Track A 原始 SQLite 迁移断言已补齐；Track B C6 `scopeGaps` 元素/`diffTruncated` 布尔校验与只读轮 `invalid` 门控已修复补测；Track C `worker_disabled` 原因断言已补齐；全量离线测试 `506/506` 全绿）。

## 偏离与调整

- **方案单盲评审减量收紧（`v5.2.1` Patch）**：采纳 `gpt-expert` 单盲评审意见，将涉及跨模板权限与旧重放兼容的 `single` `members` 默认 `worker` 用途（原 B4-2）及涉及公开 MCP Schema 增量的 `overseer_submit_wait.mode`（原 B5-1）明确延期留待 `v5.3.0`，同步移除 `case-advance-single.ts` 的重复生产修补，确保 `v5.2.1` 100% 向后兼容且不拖长周期。
- **并行施工编排（经用户授权）**：为消除 Wave 1 与 Wave 3.3 在 `packages/store/src` 的文件交叉、最大化并行吞吐，将 Wave 1–3 按零文件重叠原则拆为 3 条独立 `worktree` + 1v1 盲审 `review_loop` 通道并行执行：
  - **Track A（Store & 停止回执）**：Wave 1 全量 + Wave 3.3（盲审 `stopEvidence: null` + `buildFinalStopReceipt` 内部读、`query(detail)` 洗临时轮、`board-artifact.ts`/`queries-views-extra.ts` 防跨 Run 与 UTF-8 双对齐）；
  - **Track B（Drivers & `dispatch-context`）**：Wave 3.1（`source-context` GPT `default` 变更清单）+ Wave 3.2（`codex-gpt` 预拆/忙态/终稿）+ Wave 3.3（`agy-acp` 缺 exe 与早期 `sessionKey`）；
  - **Track C（MCP & `service.ts`）**：Wave 2 全量（探活超时、`dispatch(implement)` 走 `worker` 槽、`pause`/`close`/`release` 空串）。
  - 3 路均以 `maxReworks: 0` 跑完 1v1 盲审后由主代理核实、按需定向修缮并合入 `plan/p0-settle-high-roi`，再统一执行 Wave 4（Spec / `inbox.md` / `v5.2.1` 发版验证）。

## 债务记录

- （若施工中产生未偿残债，附 `文件#符号` 锚点与偿还条件，收尾前转记对应活体 Spec）

## 意外发现

- （记录施工期发现的源码/测试意外情况）

## 阻塞根因

- （若遇阻塞记录根因与处置）
