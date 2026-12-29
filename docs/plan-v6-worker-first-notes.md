# plan-v6-worker-first-notes

## 待跟进
- [W1/W2 · 方案三审 P2] 在 `packages/store/src/writes-case-multi.ts` 与 `packages/store/src/writes-case-reserve.ts` 首轮及后继 Run 的 `input_json` 冻结 `rosterRevision`，使 `session-reuse.ts` 连续链仅认可同房、同版本且 `binding.deliveredPeerGuide === true` 的记录（沿用既有投递后记账，无需额外哈希）。
- [W3 · 方案三审 P2] 清理 `packages/sidecar/src/case-engine-resume.ts` 旧预留构造时，保留仍由 `packages/sidecar/src/case-engine.ts` 消费的返工判断与冻结交付回溯函数。

## 偏离与调整
- （暂无）

## 债务记录
- （暂无）

## 意外发现
- （暂无）

## 阻塞根因
- （暂无）
