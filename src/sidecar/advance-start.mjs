// Case 开案首轮启动规划子模块（Sidecar 层）：
// 统一收口建案事务初始规格装配（buildInitialCaseLaunchPlan）与已预留初始 Runs 的首轮派发。
import { shouldDefaultCodexEphemeral } from '../shared/case.mjs';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { normalizeTurnContext } from '../shared/protocol.mjs';
import { resolveWorkspaceCheckoutMeta } from '../shared/workspace.mjs';
import { findCaseMember } from './peer.mjs';

/**
 * 装配建案单事务内所需的初始执行快照、排他资源键、首轮触发帖与初始 Run 列表。
 * 保持全模板原子建案契约（消灭多成员 running + 0 active runs 空悬窗口）。
 */
export function buildInitialCaseLaunchPlan({
  casePlan,
  normalized,
  project = null,
  workspace = null,
  scopedDispatcher,
}) {
  const executionSnapshots = {};
  const preStartKeysByMemberId = {};
  const wsSrc =
    workspace && typeof workspace === 'object'
      ? workspace
      : (project?.workspace && typeof project.workspace === 'object' ? project.workspace : null);
  const rawRootForDraft =
    (typeof wsSrc?.checkoutRoot === 'string' && wsSrc.checkoutRoot.trim()) ||
    (typeof project?.root === 'string' && project.root.trim()) ||
    (typeof normalized.projectPath === 'string' && normalized.projectPath.trim()) ||
    null;
  const draftWsMeta = rawRootForDraft
    ? resolveWorkspaceCheckoutMeta(rawRootForDraft, wsSrc, {
        fallbackCwd:
          (typeof wsSrc?.cwd === 'string' && wsSrc.cwd.trim()) ||
          (typeof project?.root === 'string' && project.root.trim()) ||
          (typeof normalized.projectPath === 'string' && normalized.projectPath.trim()) ||
          null,
      })
    : null;
  const effectiveDraftWorkspace = draftWsMeta?.ok
    ? {
        ...(normalized.workspace ?? { mode: 'direct' }),
        ...(wsSrc ?? {}),
        cwd: draftWsMeta.cwd,
        checkoutRoot: draftWsMeta.checkoutRoot,
        checkoutKey: draftWsMeta.checkoutKey,
        cwdRel: draftWsMeta.cwdRel,
        gitState: draftWsMeta.gitState,
      }
    : (wsSrc ?? normalized.workspace ?? { mode: 'direct' });
  const draftCodexConfig = {
    independentReview: normalized.independentReview,
    ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
    ...(normalized.ephemeral !== undefined ? { ephemeral: normalized.ephemeral } : {}),
    ...(shouldDefaultCodexEphemeral(normalized) ? { codexDefaultEphemeral: true } : {}),
    workspace: effectiveDraftWorkspace,
  };
  const draftCaseRecord = {
    id: null,
    template: normalized.template,
    members: normalized.members,
    projectId: project?.projectId ?? normalized.projectId ?? null,
    projectRoot: project?.root ?? normalized.projectPath ?? null,
    config: draftCodexConfig,
  };

  for (const m of normalized.members) {
    const adapter = scopedDispatcher.resolveAdapterForMember(m);
    executionSnapshots[m.id] = scopedDispatcher.buildSnapshotForMember(m, adapter);
    if (normalized.template === 'single') {
      const preKeys = scopedDispatcher.resolvePreStartExclusiveKeys({
        caseRecord: draftCaseRecord,
        member: m,
        triggerPost: null,
        adapter,
        workspaceInfo: { workspace: effectiveDraftWorkspace },
      });
      if (preKeys.sessionKey || preKeys.memoryKey) {
        preStartKeysByMemberId[m.id] = preKeys;
      }
    }
  }

  let initialTriggerPost = null;
  let initialRuns = undefined;

  if (normalized.template !== 'single') {
    const buildInitialRunSpec = ({
      member,
      phase,
      turnContext,
      accessOverride = null,
      purposeOverride = null,
      triggerPost = null,
      workspaceId = null,
      deferWorkspaceLock = false,
      inputExtra = {},
    }) => {
      const adapter = scopedDispatcher.resolveAdapterForMember(member);
      const effectiveAccess = accessOverride ?? member.access;
      const effectivePurpose = purposeOverride ?? member.purpose;
      const normalizedTc = normalizeTurnContext(turnContext);
      const initialInput = {
        phase,
        turnContext: normalizedTc,
        ...inputExtra,
      };
      const preKeys = scopedDispatcher.resolvePreStartExclusiveKeys({
        caseRecord: draftCaseRecord,
        member: { ...member, access: effectiveAccess, purpose: effectivePurpose },
        run: { input: initialInput, access: effectiveAccess, purpose: effectivePurpose, adapter },
        triggerPost,
        adapter,
        workspaceInfo: { workspace: effectiveDraftWorkspace },
      });
      return {
        memberId: member.id,
        purpose: effectivePurpose,
        access: effectiveAccess,
        adapter,
        workspaceId,
        deferWorkspaceLock,
        sessionKey: preKeys.sessionKey,
        memoryKey: preKeys.memoryKey,
        executionSnapshot: executionSnapshots[member.id],
        input: initialInput,
      };
    };

    if (casePlan.kind === 'consult') {
      const members = casePlan.participants;
      const tc = { stage: 'consult', round: 1 };
      initialTriggerPost = {
        kind: 'solicit',
        fromMember: null,
        toMembers: members.map((m) => m.id),
        payload: {
          independentReview: casePlan.blind,
          phase: 'consult',
          turnContext: tc,
        },
      };
      initialRuns = members.map((m) =>
        buildInitialRunSpec({
          member: m,
          phase: 'consult',
          turnContext: tc,
          accessOverride: 'read',
          triggerPost: initialTriggerPost,
        }),
      );
    } else if (casePlan.kind === 'salon') {
      const participants = casePlan.participants;
      if (!casePlan.blindFirst) {
        const firstMember = participants[0];
        const tc = { stage: 'salon_turn', round: 1 };
        initialTriggerPost = {
          kind: 'solicit',
          fromMember: null,
          toMembers: [firstMember.id],
          payload: {
            independentReview: false,
            phase: 'salon_turn',
            round: 1,
            seatIndex: 0,
            unanimousMembers: [],
            turnContext: tc,
          },
        };
        initialRuns = [
          buildInitialRunSpec({
            member: firstMember,
            phase: 'salon_turn',
            turnContext: tc,
            accessOverride: 'read',
            triggerPost: initialTriggerPost,
            inputExtra: { seatIndex: 0, unanimousMembers: [] },
          }),
        ];
      } else {
        const tc = { stage: 'salon_blind', round: 1 };
        initialTriggerPost = {
          kind: 'solicit',
          fromMember: null,
          toMembers: participants.map((m) => m.id),
          payload: {
            independentReview: true,
            phase: 'salon_blind',
            round: 1,
            turnContext: tc,
          },
        };
        initialRuns = participants.map((m) =>
          buildInitialRunSpec({
            member: m,
            phase: 'salon_blind',
            turnContext: tc,
            accessOverride: 'read',
            triggerPost: initialTriggerPost,
          }),
        );
      }
    } else if (casePlan.kind === 'review_loop') {
      const effectiveAuthor = { ...casePlan.lead, purpose: 'implement', access: 'write' };
      const wsMode = normalized.workspace?.mode || 'direct';
      initialRuns = [
        buildInitialRunSpec({
          member: effectiveAuthor,
          phase: 'implement',
          turnContext: { stage: 'implement', cycle: 0, round: 1 },
          accessOverride: 'write',
          purposeOverride: 'implement',
          triggerPost: null,
          workspaceId: wsMode === 'reuse' ? normalized.workspace.workspaceId : null,
          deferWorkspaceLock: wsMode === 'worktree',
        }),
      ];
    } else {
      initialRuns = [];
    }
  }

  return {
    executionSnapshots,
    preStartKeysByMemberId,
    initialTriggerPost,
    initialRuns,
  };
}

/**
 * 创建开案首轮启动器（已移除废弃的旧版补预留兜底分支；建案事务统一原子预留全模板初始 Runs）。
 */
export function createAdvanceStart(ctx) {
  const { store, dispatcher, scheduleLaunchBatch, getPostByIdInternal, getLatestControlPost } = ctx;

  async function advanceOnCaseStart({
    caseRecord,
    precheckedCapsByMemberId = null,
    dispatcher: dispatcherOverride = null,
  }) {
    const d = dispatcherOverride ?? dispatcher;
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };

    const existingRuns = Array.isArray(fresh.runs) ? fresh.runs : [];
    if (existingRuns.length === 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${fresh.template} 委托缺少预留的初始 Run（caseId=${fresh.id}）。`,
        { reason: `${fresh.template}_initial_run_missing` },
      );
    }

    scheduleLaunchBatch(
      existingRuns.map((r) => {
        const rawMember = findCaseMember(fresh, r.memberId);
        const member = fresh.template === 'review_loop' && r.access === 'write'
          ? { ...rawMember, purpose: r.purpose || 'implement', access: 'write' }
          : rawMember;
        return {
          caseRecord: fresh,
          run: r,
          member,
          triggerPost: getPostByIdInternal(fresh, r.triggerPostId) ?? getLatestControlPost(fresh),
          precheckedCaps: precheckedCapsByMemberId?.[r.memberId],
          dispatcher: d,
        };
      }),
    );
    return { action: 'launched', runs: existingRuns };
  }

  return { advanceOnCaseStart };
}
