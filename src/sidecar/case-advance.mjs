// Case 统一状态推进器薄门面（Sidecar 层）：
// 拆分自原 3,333L 单体，按单向无环子域装配：advance-helpers / advance-gather-eval -> advance-start / advance-ask -> advance-gather -> advance-rework -> advance-resume。
import { createAdvanceAsk } from './advance-ask.mjs';
import { createAdvanceGather } from './advance-gather.mjs';
import { createAdvanceContext } from './advance-helpers.mjs';
import { createAdvanceResume } from './advance-resume.mjs';
import { createAdvanceRework } from './advance-rework.mjs';
import { createAdvanceStart } from './advance-start.mjs';

/**
 * 创建 4 模板统一 Case 状态推进器。
 */
export function createCaseAdvancer(deps) {
  const ctx = createAdvanceContext(deps);
  const startMod = createAdvanceStart(ctx);
  const askMod = createAdvanceAsk(ctx);
  const gatherMod = createAdvanceGather(ctx, askMod);
  const reworkMod = createAdvanceRework(ctx, gatherMod);
  const resumeMod = createAdvanceResume(ctx, askMod, gatherMod, reworkMod);

  return {
    advanceOnCaseStart: startMod.advanceOnCaseStart,
    advanceOnResume: resumeMod.advanceOnResume,
    planAdvanceAfterRunSettled: gatherMod.planAdvanceAfterRunSettled,
    materializeLaunchItems: ctx.materializeLaunchItems,
    executePendingHandover: reworkMod.executePendingHandover,
  };
}
