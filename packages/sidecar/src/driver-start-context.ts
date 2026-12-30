// packages/sidecar/src/driver-start-context.ts — 驱动启动上下文装配与生命周期回调桥接（bound / beforeSend / started / assertCurrent）

import {
  isActiveRunStatus,
  type DeliveredContextMetadata,
  type DriverStartContextPort,
  type DriverStartHooksPort,
  type EphemeralTriState,
  type ImageAttachmentSpec,
  type PeerToolApprovalRule,
  type RunAccess,
  type StructuredPromptPort,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import type { StoreHandle } from '@ovsr/store';

export interface StartContextLaunchMeta {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly independentBlind?: boolean;
  readonly checkoutKey?: string;
  readonly workerId?: string;
  readonly workerInstanceId?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly sessionDir?: string;
  readonly keepSessionDir?: boolean;
  readonly memberSlot?: number;
  readonly threadId?: string;
  readonly expectedLastTurnId?: string;
  readonly expectEmptyThreadHistory?: boolean;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly threadTitleKind?: 'blind_placeholder' | 'topic';
  readonly expectedBlindTitle?: string;
  readonly sessionMeta?: Readonly<Record<string, unknown>> | null;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly inlinePeerActive?: boolean;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
}

export interface PreparedPromptBundle {
  readonly rawPrompt: string;
  readonly structuredPrompt?: StructuredPromptPort;
  readonly caseContextEmbeddedInRawPrompt: true;
  readonly pendingDeliveryMeta: DeliveredContextMetadata;
  readonly entryPaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly images?: readonly ImageAttachmentSpec[];
  readonly skipCaseSourceRun?: boolean;
}

/** 构造驱动启动上下文及 bound / beforeSend / started / assertCurrent 生命周期回调。 */
export function buildDriverStartContext(params: {
  readonly req: StartContextLaunchMeta;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly runsDir?: string;
  readonly worktree?: WorktreeAttachment;
  readonly preparedPrompt?: PreparedPromptBundle;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly assertEligible: (runId: string, caseId: string, segment: number) => void;
  readonly onActivity?: DriverStartHooksPort['onActivity'];
  readonly onAfterStarted?: (runId: string, startedActivityText?: string) => void;
}): DriverStartContextPort {
  const {
    req,
    instanceId,
    store,
    runsDir,
    worktree,
    preparedPrompt,
    enqueueRunOp,
    assertEligible,
    onActivity,
    onAfterStarted,
  } = params;
  const { runId, caseId, segment } = req;

  return {
    runId,
    instanceId,
    caseId,
    segment,
    memberId: req.memberId,
    role: req.role,
    adapter: req.adapter,
    purpose: req.purpose,
    access: req.access,
    brief: req.brief,
    ephemeralTriState: req.ephemeralTriState,
    cwd: worktree?.worktreeCwd ?? req.cwd,
    cwdRel: worktree?.cwdRel ?? req.cwdRel,
    ...(runsDir ? { runsDir } : {}),
    // 托管运行由 Sidecar 唯一归档 report.md；完整保留 runsDir 供驱动读取历史来源归档
    managedReportArchive: true,
    ...(worktree ? { worktree } : {}),
    ...(preparedPrompt
      ? {
          rawPrompt: preparedPrompt.rawPrompt,
          ...(preparedPrompt.structuredPrompt
            ? { structuredPrompt: preparedPrompt.structuredPrompt }
            : {}),
          caseContextEmbeddedInRawPrompt: preparedPrompt.caseContextEmbeddedInRawPrompt,
          pendingDeliveryMeta: preparedPrompt.pendingDeliveryMeta,
          ...(preparedPrompt.entryPaths ? { entryPaths: preparedPrompt.entryPaths } : {}),
          ...(preparedPrompt.scope ? { scope: preparedPrompt.scope } : {}),
          ...(preparedPrompt.imagePaths ? { imagePaths: preparedPrompt.imagePaths } : {}),
          ...(preparedPrompt.images ? { images: preparedPrompt.images } : {}),
        }
      : {
          ...(req.entryPaths ? { entryPaths: req.entryPaths } : {}),
          ...(req.scope ? { scope: req.scope } : {}),
          ...(req.imagePaths ? { imagePaths: req.imagePaths } : {}),
        }),
    ...(!preparedPrompt?.skipCaseSourceRun && req.sourceRunId ? { sourceRunId: req.sourceRunId } : {}),
    ...(!preparedPrompt?.skipCaseSourceRun && req.sourceMode ? { sourceMode: req.sourceMode } : {}),
    ...(req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    ...(req.sessionKey ? { sessionKey: req.sessionKey } : {}),
    ...(req.sessionDir ? { sessionDir: req.sessionDir } : {}),
    ...(req.keepSessionDir !== undefined ? { keepSessionDir: req.keepSessionDir } : {}),
    ...(req.memberSlot !== undefined ? { memberSlot: req.memberSlot } : {}),
    ...(req.threadId ? { threadId: req.threadId } : {}),
    ...(req.expectedLastTurnId ? { expectedLastTurnId: req.expectedLastTurnId } : {}),
    ...(req.expectEmptyThreadHistory ? { expectEmptyThreadHistory: true } : {}),
    ...(req.ephemeral !== undefined ? { ephemeral: req.ephemeral } : {}),
    ...(req.projectName ? { projectName: req.projectName } : {}),
    ...(req.fallbackProjectName ? { fallbackProjectName: req.fallbackProjectName } : {}),
    ...(req.threadTitle ? { threadTitle: req.threadTitle } : {}),
    ...(req.threadTitleKind ? { threadTitleKind: req.threadTitleKind } : {}),
    ...(req.expectedBlindTitle ? { expectedBlindTitle: req.expectedBlindTitle } : {}),
    ...(req.sessionMeta ? { sessionMeta: req.sessionMeta } : {}),
    ...(req.workerId ? { workerId: req.workerId } : {}),
    ...(req.workerInstanceId ? { workerInstanceId: req.workerInstanceId } : {}),
    ...(req.memoryKey ? { memoryKey: req.memoryKey } : {}),
    ...(req.memoryScope !== undefined ? { memoryScope: req.memoryScope } : {}),
    ...(req.hermesHome ? { hermesHome: req.hermesHome } : {}),
    ...(req.independentBlind !== undefined ? { independentBlind: req.independentBlind } : {}),
    ...(req.checkoutKey ? { checkoutKey: req.checkoutKey } : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.thoughtLevel ? { thoughtLevel: req.thoughtLevel } : {}),
    ...(req.mode !== undefined ? { mode: req.mode } : {}),
    ...(req.mcpServers && req.mcpServers.length > 0 ? { mcpServers: req.mcpServers } : {}),
    ...(req.peerToolApproval ? { peerToolApproval: req.peerToolApproval } : {}),
    ...(req.deadlineAt !== undefined ? { deadlineAt: req.deadlineAt } : {}),
    hooks: {
      assertCurrent: async () => {
        await enqueueRunOp(runId, () => {
          assertEligible(runId, caseId, segment);
        });
      },
      onBound: async (binding) => {
        await enqueueRunOp(runId, () => {
          const current = store.queryRunStatus(runId);
          if (!current || !isActiveRunStatus(current.status)) return;
          // 仅落基础会话绑定，严禁修改 send_state 或写入 delivered* 元数据
          store.updateRunBinding({
            runId,
            instanceId,
            binding,
          });
        });
      },
      onBeforeSend: async (patch) => {
        // 严禁在 onBeforeSend 钩子内直接提交 cancelled_before_send 结算：
        // 若驱动已拉起真实子进程（如 agy-acp），仅抛出 CancelledBeforeSendAbort 让驱动/引擎先完成 8s 停稳再按真实停稳证据结算，
        // 避免子进程未停稳即提前放锁关案并吞弃 unknown 证据。
        await enqueueRunOp(runId, () => {
          assertEligible(runId, caseId, segment);
          if (patch?.sessionKey || patch?.memoryKey) {
            store.reserveKeys({
              runId,
              instanceId,
              sessionKey: patch.sessionKey,
              memoryKey: patch.memoryKey,
            });
          }
          store.markBeforeSend({
            runId,
            instanceId,
            binding: patch?.binding,
            turnId: patch?.turnId,
          });
        });
      },
      onStarted: async (patch) => {
        await enqueueRunOp(runId, () => {
          const current = store.queryRunStatus(runId);
          if (!current || !isActiveRunStatus(current.status)) return;
          const mergedExec: Record<string, unknown> = {
            ...(patch?.execution ?? {}),
            ...(req.inlinePeerActive !== undefined
              ? { inlinePeerActive: req.inlinePeerActive }
              : {}),
          };
          const bindingTurnId =
            typeof patch?.binding?.['turnId'] === 'string' &&
            (patch.binding['turnId'] as string).trim().length > 0
              ? (patch.binding['turnId'] as string).trim()
              : undefined;
          store.markStarted({
            runId,
            instanceId,
            activityText: patch?.activityText,
            execution: Object.keys(mergedExec).length > 0 ? mergedExec : patch?.execution,
            binding: patch?.binding,
            ...(bindingTurnId ? { turnId: bindingTurnId } : {}),
          });
          onAfterStarted?.(runId, patch?.activityText);
        });
      },
      ...(onActivity ? { onActivity } : {}),
    },
  };
}
