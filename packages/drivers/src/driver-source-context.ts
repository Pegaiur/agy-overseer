// packages/drivers/src/driver-source-context.ts — 三驱动共享 source-context 前置装配与合法差异契约表
//
// 三驱动合法差异契约（仅抽离完全同构片段，以下边界必须各自独立保留）：
// | 维度               | agy-acp                                           | codex-gpt                                    | hermes-acp                                              |
// | ------------------ | ------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------- |
// | driverProfile      | 'acp'（默认报告摘录 6 KiB）                        | 'gpt'（默认报告摘录 12 KiB）                  | 'acp'（默认报告摘录 6 KiB）                              |
// | 检出坐标推导       | 非 worktree 且 git 失败时按 cwdRel 层级向上还原     | realpathSafe + 有 sourceRunId 时 probeWorkspace | 初始承接 context.checkoutKey（供 memoryKey 4 域计算）     |
// | 可执行探测与预检   | 持久目录归属校验 + 预建目录前预验 prompt；未命中回落裸名 | 缺可执行报 executable_not_found               | 先建隔离 workerEnv / hermesHome；缺 CLI 附 hermes_not_installed |
// | onStarted 与账本   | ACP 生命周期 + 图片加载 + AgyWireUsageTracker      | Codex JSON-RPC 连接 + 线程连续性校验          | ACP 生命周期 + config 协商 + Gateway 静默护栏            |

import type {
  CanonicalDriverId,
  DeliveredContextMetadata,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  StopEvidence,
  WorktreeAttachment,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import {
  assembleAgyPromptText,
  normalizeEntryPaths,
  resolveUnifiedContext,
  wrapSourceContextSections,
  type SourceRunRecordLike,
} from './source-context.ts';

type UnifiedContextOutcome = ReturnType<typeof resolveUnifiedContext>;
type UnifiedContextSuccess = Extract<UnifiedContextOutcome, { readonly ok: true }>;

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 构造发前阻断时的立即结算句柄（未启动停稳证据，零子进程拉起）。 */
export function createImmediateBlockedHandle(
  driverId: CanonicalDriverId,
  runId: string,
  outcome: DriverRunOutcomePort,
): DriverRunHandlePort {
  const settled = Promise.resolve(outcome);
  const evidence = outcome.stopEvidence ?? createUnstartedStopEvidence();
  return {
    runId,
    capabilities: STATIC_DRIVER_CAPABILITIES[driverId],
    endTurnReceived: false,
    async stop(): Promise<StopEvidence | null> {
      return evidence;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return settled;
    },
  };
}

/**
 * 解析 worktree 归属的宿主检出坐标：存在 sourceCheckoutRoot 时按宿主物理检出身份做同检出校验
 * （贯通 worktree <-> direct 与 worktree <-> worktree）。
 */
export function resolveWorktreeOriginCheckout(
  worktree: WorktreeAttachment,
  platform: NodeJS.Platform,
): { readonly checkoutRoot: string; readonly checkoutKey: string } {
  const rawOrigin = nonEmptyTrimmed(worktree.sourceCheckoutRoot);
  if (rawOrigin) {
    const resolvedOrigin = realpathSafe(rawOrigin);
    return {
      checkoutRoot: resolvedOrigin,
      checkoutKey: worktree.checkoutKey.startsWith('git:')
        ? `git:${foldPathKey(resolvedOrigin, platform)}`
        : worktree.checkoutKey,
    };
  }
  return {
    checkoutRoot: worktree.checkoutRoot,
    checkoutKey: worktree.checkoutKey,
  };
}

export type DriverSourceContextPrecheckResult =
  | { readonly ok: true; readonly unified: UnifiedContextSuccess }
  | { readonly ok: false; readonly blocked: DriverRunHandlePort };

/**
 * 三驱动共享的 sourceRunId 强解析与统一 source-context 校验：
 * - 显式指定 sourceRunId 但未注入解析器或找不到上游记录时一律 Fail-Closed 返回 preStartBlocked 句柄；
 * - 检出坐标由各驱动按自身合法差异计算后传入，本函数零策略开关。
 */
export function resolveDriverSourceContext(params: {
  readonly driverId: CanonicalDriverId;
  readonly driverProfile: 'acp' | 'gpt';
  readonly context: DriverStartContextPort;
  readonly resolveSourceRun?: (sourceRunId: string) => SourceRunRecordLike | null;
  readonly targetCheckoutRoot: string;
  readonly targetCheckoutKey?: string;
  readonly platform: NodeJS.Platform;
}): DriverSourceContextPrecheckResult {
  const { driverId, driverProfile, context, resolveSourceRun, targetCheckoutRoot, targetCheckoutKey, platform } =
    params;

  const requestedSourceRunId = nonEmptyTrimmed(context.sourceRunId);
  let sourceRun: SourceRunRecordLike | null = null;
  if (requestedSourceRunId) {
    if (!resolveSourceRun) {
      return {
        ok: false,
        blocked: createImmediateBlockedHandle(driverId, context.runId, {
          status: 'blocked',
          reason: 'source_resolver_unavailable',
          message: `已指定上游来源 ${requestedSourceRunId}，但驱动未注入来源解析器，拒绝静默跳过。`,
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        }),
      };
    }
    sourceRun = resolveSourceRun(requestedSourceRunId);
    if (!sourceRun) {
      return {
        ok: false,
        blocked: createImmediateBlockedHandle(driverId, context.runId, {
          status: 'blocked',
          reason: 'source_run_not_found',
          message: `找不到上游来源运行：${requestedSourceRunId}`,
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        }),
      };
    }
  }

  const unified = resolveUnifiedContext({
    caseContextEmbeddedInRawPrompt: context.caseContextEmbeddedInRawPrompt,
    sourceRun,
    requestedSourceRunId,
    sourceMode: context.sourceMode,
    driverProfile,
    runsDir: context.runsDir,
    targetCheckoutRoot,
    targetCheckoutKey,
    platform,
    existingPendingMeta: context.pendingDeliveryMeta,
  });

  if (!unified.ok) {
    return {
      ok: false,
      blocked: createImmediateBlockedHandle(driverId, context.runId, {
        status: 'blocked',
        reason: unified.reason,
        message: unified.message,
        preStartBlocked: true,
        stopEvidence: createUnstartedStopEvidence(),
      }),
    };
  }

  return { ok: true, unified };
}

/** 共享直连 entryPaths 规范化、source-context 包装、最终 prompt 装配与 pendingDeliveryMeta 合并。 */
export function assembleDriverPromptAndDeliveryMeta(
  context: DriverStartContextPort,
  unified: UnifiedContextSuccess,
): {
  readonly promptText: string;
  readonly pendingDeliveryMeta: DeliveredContextMetadata;
  readonly directEntryPaths?: readonly string[];
} {
  const hasRawPrompt = nonEmptyTrimmed(context.rawPrompt) !== undefined;
  const directEntryPaths =
    !hasRawPrompt && context.entryPaths && context.entryPaths.length > 0
      ? normalizeEntryPaths(context.entryPaths)
      : undefined;
  const wrappedExtra = wrapSourceContextSections(unified.sections, unified.mode);
  const promptText = assembleAgyPromptText({
    rawPrompt: hasRawPrompt ? context.rawPrompt : undefined,
    prompt: context.prompt,
    brief: context.brief,
    scope: hasRawPrompt ? undefined : context.scope,
    entryPaths: directEntryPaths,
    wrappedContext: wrappedExtra,
    access: context.access,
  });
  const pendingDeliveryMeta: DeliveredContextMetadata =
    directEntryPaths && !unified.pendingDeliveryMeta.deliveredEntryPaths
      ? { ...unified.pendingDeliveryMeta, deliveredEntryPaths: directEntryPaths }
      : unified.pendingDeliveryMeta;

  return {
    promptText,
    pendingDeliveryMeta,
    ...(directEntryPaths ? { directEntryPaths } : {}),
  };
}
