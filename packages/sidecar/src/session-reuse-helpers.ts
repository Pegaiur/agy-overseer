// packages/sidecar/src/session-reuse-helpers.ts — 会话复用纯辅助函数与 salon_blind 广播选中 seed 校验（B6）

import {
  CODEX_ADAPTER_ID,
  compileRunTurnSpec,
  decodeCodexSandboxValue,
  isEphemeralRun,
  isMemberEligibleForInitialCaseThread,
  normalizeCodexSandboxMode,
  resolveRunResumeKind,
  sanitizeCodexSandboxDetail,
  type CaseTemplate,
  type RunAccess,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import type { CaseDetailView, PostView, RunDetailView } from '@ovsr/store';
import type { SessionFingerprint } from './session-reuse.ts';

export function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractPriorObservedSandboxMode(binding: Readonly<Record<string, unknown>>): string | null {
  const observedObj = asRecord(binding['observed']);
  const detail = sanitizeCodexSandboxDetail(observedObj?.['sandboxDetail']);
  if (detail) return normalizeCodexSandboxMode(detail.mode);
  const decodedObserved = decodeCodexSandboxValue(observedObj?.['sandbox']);
  if (decodedObserved?.sandboxDetail) {
    return normalizeCodexSandboxMode(decodedObserved.sandboxDetail.mode);
  }
  const diagObj = asRecord(binding['configDiagnostics']);
  const sandboxDiag = asRecord(diagObj?.['sandbox']);
  const decodedDiag = decodeCodexSandboxValue(sandboxDiag?.['observed']);
  if (decodedDiag?.sandboxDetail) {
    return normalizeCodexSandboxMode(decodedDiag.sandboxDetail.mode);
  }
  return null;
}

/**
 * 检查历史持久 Run 的 binding.observed 与 binding.configDiagnostics 是否存在策略/模式/模型/沙箱漂移：
 * - 命中任一漂移返回 'observed_policy_drift'，阻断自动复挂被漂移污染的历史会话；
 * - 仅用于自动复用路径，严禁用于手动显式 resumeSessionId / threadId 降级。
 */
export function checkPriorObservedPolicyDrift(params: {
  readonly prior: RunDetailView;
  readonly adapter: string;
  readonly access: RunAccess;
  readonly requestedModel?: string | null;
  readonly effectiveMode?: string | null;
}): 'observed_policy_drift' | null {
  const binding = params.prior.binding;
  const observedObj = asRecord(binding['observed']);
  const configObservedObj = asRecord(asRecord(binding['config'])?.['observed']);
  const diagObj = asRecord(binding['configDiagnostics']);
  const modelDiag = asRecord(diagObj?.['model']);
  const modeDiag = asRecord(diagObj?.['mode']);

  const priorObservedModel =
    nonEmpty(observedObj?.['model']) ??
    nonEmpty(configObservedObj?.['model']) ??
    nonEmpty(modelDiag?.['observed']) ??
    nonEmpty(binding['model']);
  const modelDiagStatus = nonEmpty(modelDiag?.['status']);
  const reqModel = nonEmpty(params.requestedModel);

  if (reqModel !== null && priorObservedModel !== null && priorObservedModel !== reqModel) {
    return 'observed_policy_drift';
  }
  if (
    (modelDiagStatus === 'mismatch' || modelDiagStatus === 'unsupported') &&
    (reqModel !== null ? priorObservedModel !== reqModel : priorObservedModel === null)
  ) {
    return 'observed_policy_drift';
  }

  if (params.adapter !== CODEX_ADAPTER_ID) {
    const priorObservedMode =
      nonEmpty(observedObj?.['mode']) ??
      nonEmpty(configObservedObj?.['mode']) ??
      nonEmpty(modeDiag?.['observed']);
    const modeDiagStatus = nonEmpty(modeDiag?.['status']);
    const effectiveMode = nonEmpty(params.effectiveMode) ?? 'auto';
    if (priorObservedMode !== null && priorObservedMode !== effectiveMode) {
      return 'observed_policy_drift';
    }
    if (
      (modeDiagStatus === 'mismatch' || modeDiagStatus === 'unsupported') &&
      priorObservedMode !== effectiveMode
    ) {
      return 'observed_policy_drift';
    }
  }

  if (params.adapter === CODEX_ADAPTER_ID) {
    const priorSandboxMode = extractPriorObservedSandboxMode(binding);
    const sandboxDiagStatus = nonEmpty(asRecord(diagObj?.['sandbox'])?.['status']);
    if (params.access === 'write' && priorSandboxMode === 'read-only') {
      return 'observed_policy_drift';
    }
    // B5：仅拦截已记录只读收窄失配/降级的历史只读会话；正常续聊可写基线线程（status='unverified'）绝不误判为漂移
    if (
      params.access === 'read' &&
      (sandboxDiagStatus === 'mismatch' || sandboxDiagStatus === 'unsupported')
    ) {
      return 'observed_policy_drift';
    }
  }

  return null;
}

export function extractPriorRunFingerprint(
  prior: RunDetailView,
  caseDetail: CaseDetailView,
): SessionFingerprint | null {
  const rawFp = prior.binding['fingerprint'];
  if (rawFp && typeof rawFp === 'object' && !Array.isArray(rawFp)) {
    const fp = rawFp as Record<string, unknown>;
    if (
      typeof fp['adapter'] === 'string' &&
      typeof fp['cwdFolded'] === 'string' &&
      fp['cwdFolded'].length > 0 &&
      (fp['access'] === 'read' || fp['access'] === 'write')
    ) {
      return {
        adapter: fp['adapter'],
        model: nonEmpty(fp['model']),
        thoughtLevel: nonEmpty(fp['thoughtLevel']),
        mode: nonEmpty(fp['mode']) ?? 'auto',
        access: fp['access'],
        cwdFolded: fp['cwdFolded'],
      };
    }
  }

  const reqObj =
    prior.binding['requested'] && typeof prior.binding['requested'] === 'object'
      ? (prior.binding['requested'] as Record<string, unknown>)
      : {};
  const model =
    nonEmpty(prior.execution['model']) ??
    nonEmpty(reqObj['model']) ??
    nonEmpty(prior.input['model']);
  const thoughtLevel =
    nonEmpty(prior.execution['thoughtLevel']) ??
    nonEmpty(prior.execution['effort']) ??
    nonEmpty(reqObj['effort']) ??
    nonEmpty(prior.input['thoughtLevel']);
  const mode =
    nonEmpty(prior.execution['mode']) ??
    nonEmpty(prior.input['mode']) ??
    'auto';

  const wsLc = prior.workspace?.lifecycle ?? {};
  const isSameCase = prior.caseId === caseDetail.caseId;
  const priorCwd =
    nonEmpty(prior.input['cwd']) ??
    (prior.workspace?.kind === 'worktree' ? nonEmpty(wsLc['worktreeCwd']) : null) ??
    nonEmpty(prior.workspace?.checkoutRoot) ??
    (isSameCase ? nonEmpty(caseDetail.config['caseCwd']) : null) ??
    nonEmpty(caseDetail.projectRoot);
  if (!priorCwd) return null;

  return {
    adapter: prior.adapter,
    model,
    thoughtLevel,
    mode,
    access: prior.access,
    cwdFolded: foldPathKey(realpathSafe(priorCwd)),
  };
}

export function resolveNormalizedStageAndVia(params: {
  readonly runInput: Readonly<Record<string, unknown>>;
  readonly triggerPost?: PostView;
  readonly template: CaseTemplate;
  readonly purpose: string;
}): { readonly stage: string; readonly via: string | null } {
  const tc =
    params.runInput['turnContext'] && typeof params.runInput['turnContext'] === 'object'
      ? (params.runInput['turnContext'] as Record<string, unknown>)
      : undefined;
  const triggerTc =
    params.triggerPost?.payload['turnContext'] &&
    typeof params.triggerPost.payload['turnContext'] === 'object'
      ? (params.triggerPost.payload['turnContext'] as Record<string, unknown>)
      : undefined;

  const phase = nonEmpty(params.runInput['phase']) ?? nonEmpty(params.triggerPost?.payload['phase']);
  let stage =
    nonEmpty(tc?.['stage']) ??
    nonEmpty(triggerTc?.['stage']) ??
    nonEmpty(params.triggerPost?.payload['stage']) ??
    phase ??
    (params.template === 'consult'
      ? 'consult'
      : params.template === 'review_loop'
        ? params.purpose === 'review'
          ? 'review'
          : params.purpose === 'rework'
            ? 'rework'
            : 'implement'
        : params.template === 'salon'
          ? 'salon_turn'
          : 'single');

  // 已公开 phase:'salon_turn' 纠正残留 stage:'salon_blind'
  if (phase === 'salon_turn' && stage === 'salon_blind') {
    stage = 'salon_turn';
  }

  const via =
    nonEmpty(tc?.['via']) ??
    nonEmpty(triggerTc?.['via']) ??
    nonEmpty(params.runInput['via']) ??
    nonEmpty(params.triggerPost?.payload['via']);

  return { stage, via };
}

export function isRunExcludedFromPersistentHistory(
  run: RunDetailView,
  currentRunId: string,
  options?: { readonly workerInstanceId?: string | null },
): boolean {
  if (run.runId === currentRunId) return true;
  if (run.input['inlinePeerAsk'] === true) return true;
  const tc = run.input['turnContext'] as Record<string, unknown> | undefined;
  if (tc?.['via'] === 'ask_reply' || tc?.['stage'] === 'ask_reply') {
    const runWorkerId = nonEmpty(run.execution['workerInstanceId']);
    const targetWorkerId = nonEmpty(options?.workerInstanceId);
    const isBorrowedWorkerAskReply =
      runWorkerId !== null && (targetWorkerId === null || runWorkerId === targetWorkerId);
    if (!isBorrowedWorkerAskReply) return true;
  }
  if (isEphemeralRun({ input: run.input, binding: run.binding })) return true;
  return false;
}

/** 从已落盘的 gather 广播中精确提取选中答卷的来源 Run ID 集合（优先对齐 replyPostIds）。 */
export function extractGatherSelectedRunIds(
  gatherPost: PostView,
  posts: readonly PostView[],
): ReadonlySet<string> {
  const runIds = new Set<string>();
  const rawReplyIds = gatherPost.payload['replyPostIds'];
  const allowedPostIds = Array.isArray(rawReplyIds)
    ? new Set(rawReplyIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))
    : null;

  const rawReplies = gatherPost.payload['replies'];
  if (Array.isArray(rawReplies)) {
    for (const entry of rawReplies) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const rawPid = obj['postId'] ?? obj['id'];
      const pid = typeof rawPid === 'number' && Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : null;
      if (allowedPostIds !== null && pid !== null && !allowedPostIds.has(pid)) continue;
      const rid = nonEmpty(obj['runId']);
      if (rid) runIds.add(rid);
    }
  }

  // 若 replyPostIds 中存在未在 embedded replies 带 runId 的答卷，回查 posts.sourceRunId
  if (allowedPostIds !== null && allowedPostIds.size > 0) {
    for (const p of posts) {
      if (allowedPostIds.has(p.id) && p.sourceRunId) {
        runIds.add(p.sourceRunId);
      }
    }
  }

  return runIds;
}

/**
 * 判定盲审持久 seed（salon_blind / review / 独立盲审 consult）及其连续 self_only 链是否解锁复用（B6 / W4 self_only）：
 * - 非盲审且非 self_only 阶段直接放行；
 * - salon_blind seed 在对应 gather 广播实际选中其 runId 时解锁（self_only 模式下还要求非局部广播）；
 * - review / 独立盲审 consult 的 isolatedBlindSeed 及后续 self_only 续聊链仅允许在 historyScope='self_only' 下解锁：
 *   若 prior 为前序 self_only 轮，沿 resumedFromRunId 回溯至原始盲审 seedRun 核验完整非局部 gather 广播、选中集资格与广播后零非 self_only 污染，
 *   并在链尾 prior 上执行本次 self_only 会话续聊；
 * - 被后续临时重跑替代的旧 seed 永不解锁，确保自动预留与实际启动采用同一判定！
 */
function isNonBlindReviewRun(run: RunDetailView): boolean {
  const tc = run.input['turnContext'] as Record<string, unknown> | undefined;
  if (nonEmpty(tc?.['stage']) !== 'review') return false;
  if (run.input['independentBlind'] === true || run.binding['isolatedBlindSeed'] === true) {
    return false;
  }
  const via = nonEmpty(tc?.['via']);
  const resumeKind = resolveRunResumeKind(run.input);
  return via === 'ask_reply' || resumeKind === 'continue' || resumeKind === 'answer_human';
}

export function checkSalonBlindRunUnlock(
  prior: RunDetailView,
  posts: readonly PostView[],
  publishingSolicitPostId?: number,
  publishingSelectedRunIds?: ReadonlySet<string>,
  historyScope?: 'self_only',
  memberRuns?: readonly RunDetailView[],
  currentRunId?: string,
): { readonly unlocked: boolean; readonly reason?: 'prior_blind_unpublished' | 'prior_blind_superseded' } {
  const priorTc = prior.input['turnContext'] as Record<string, unknown> | undefined;
  const priorStage = nonEmpty(priorTc?.['stage']);
  const priorIsSelfOnly = prior.input['historyScope'] === 'self_only';
  const priorIsIsolatedBlind =
    (priorStage === 'review' && !isNonBlindReviewRun(prior)) ||
    prior.binding['isolatedBlindSeed'] === true ||
    priorIsSelfOnly;

  if (historyScope !== 'self_only') {
    if (priorStage !== 'salon_blind' && !priorIsIsolatedBlind) return { unlocked: true };
    if (priorIsIsolatedBlind) {
      return { unlocked: false, reason: 'prior_blind_unpublished' };
    }
  }

  // historyScope === 'self_only' 时：若 prior 为前序 self_only 续聊轮，沿 resumedFromRunId 精确回溯至原始盲审 seedRun
  let seedRun: RunDetailView = prior;
  if (historyScope === 'self_only' && priorIsSelfOnly) {
    if (!memberRuns || memberRuns.length === 0) {
      return { unlocked: false, reason: 'prior_blind_superseded' };
    }
    const runById = new Map(memberRuns.map((r) => [r.runId, r]));
    const visited = new Set<string>();
    let cursor: RunDetailView = prior;
    while (cursor.input['historyScope'] === 'self_only') {
      if (visited.has(cursor.runId)) {
        return { unlocked: false, reason: 'prior_blind_superseded' };
      }
      visited.add(cursor.runId);
      if (
        cursor.status !== 'completed' ||
        cursor.releasedAt === null ||
        isEphemeralRun({ adapter: cursor.adapter, input: cursor.input, binding: cursor.binding })
      ) {
        return { unlocked: false, reason: 'prior_blind_superseded' };
      }
      const prevId = nonEmpty(cursor.binding['resumedFromRunId']);
      if (!prevId) {
        return { unlocked: false, reason: 'prior_blind_superseded' };
      }
      const prevRun = runById.get(prevId);
      if (!prevRun) {
        return { unlocked: false, reason: 'prior_blind_superseded' };
      }
      cursor = prevRun;
    }
    seedRun = cursor;
    if (
      seedRun.status !== 'completed' ||
      seedRun.releasedAt === null ||
      isEphemeralRun({ adapter: seedRun.adapter, input: seedRun.input, binding: seedRun.binding })
    ) {
      return { unlocked: false, reason: 'prior_blind_superseded' };
    }
  }

  // self_only 模式额外核验：原始盲审 seed 之后（排除当前启动中的 Run）绝不允许混入任何非 self_only 运行污染
  if (historyScope === 'self_only' && memberRuns && memberRuns.length > 0) {
    const seedIdx = memberRuns.findIndex((r) => r.runId === seedRun.runId);
    if (seedIdx < 0) {
      return { unlocked: false, reason: 'prior_blind_superseded' };
    }
    for (let i = seedIdx + 1; i < memberRuns.length; i += 1) {
      const sub = memberRuns[i]!;
      if (currentRunId && sub.runId === currentRunId) continue;
      if (sub.input['historyScope'] !== 'self_only') {
        return { unlocked: false, reason: 'prior_blind_superseded' };
      }
    }
  }

  const seedTc = seedRun.input['turnContext'] as Record<string, unknown> | undefined;
  const seedStage = nonEmpty(seedTc?.['stage']);
  const seedIsBlind =
    seedStage === 'salon_blind' ||
    (seedStage === 'review' && !isNonBlindReviewRun(seedRun)) ||
    seedRun.binding['isolatedBlindSeed'] === true;
  if (!seedIsBlind) {
    return historyScope === 'self_only'
      ? { unlocked: false, reason: 'prior_blind_unpublished' }
      : { unlocked: true };
  }

  const effectiveSolicitId =
    seedRun.triggerPostId ??
    (typeof seedTc?.['solicitPostId'] === 'number' && Number.isSafeInteger(seedTc['solicitPostId'])
      ? (seedTc['solicitPostId'] as number)
      : null);
  if (effectiveSolicitId === null) {
    return { unlocked: false, reason: 'prior_blind_unpublished' };
  }

  // 同事务正在发布的广播尚未落盘：精确核对本次选中的来源 Run ID 集合
  if (publishingSolicitPostId !== undefined && effectiveSolicitId === publishingSolicitPostId) {
    if (publishingSelectedRunIds !== undefined) {
      return publishingSelectedRunIds.has(seedRun.runId)
        ? { unlocked: true }
        : { unlocked: false, reason: 'prior_blind_superseded' };
    }
    return { unlocked: true };
  }

  const gatherPosts = posts.filter(
    (p) =>
      p.kind === 'gather' &&
      p.refPostId === effectiveSolicitId &&
      p.payload['kind'] !== 'ask_gather',
  );
  if (gatherPosts.length === 0) {
    return { unlocked: false, reason: 'prior_blind_unpublished' };
  }
  const latestGather = gatherPosts[gatherPosts.length - 1]!;
  if (
    historyScope === 'self_only' &&
    (latestGather.payload['incomplete'] === true ||
      (Array.isArray(latestGather.payload['missingMembers']) &&
        (latestGather.payload['missingMembers'] as unknown[]).length > 0))
  ) {
    return { unlocked: false, reason: 'prior_blind_unpublished' };
  }
  const selectedRunIds = extractGatherSelectedRunIds(latestGather, posts);
  if (selectedRunIds.has(seedRun.runId)) {
    return { unlocked: true };
  }
  return { unlocked: false, reason: 'prior_blind_superseded' };
}

export function isMemberEligibleForCaseThread(params: {
  readonly template: CaseTemplate;
  readonly caseConfig: Readonly<Record<string, unknown>>;
  readonly rosterMembers: readonly Readonly<Record<string, unknown>>[];
  readonly memberId: string;
}): boolean {
  return isMemberEligibleForInitialCaseThread(params);
}

/**
 * 历史旧 Run 缺 binding.deliveredPeerGuide 键时的回退判定：
 * - 仅认已交付（startedAt 非空或已 completed）、非盲、depth-0（ask_return 属 depth-0，排除 handover/ask_reply/轮内子 Run）的 full 回合；
 * - 严禁把旧版 delta 回合（如 salon_turn#1(delta)）误判为已交付协作者白名单。
 */
export function isLegacyFullRunDeliveredPeerGuide(
  detail: RunDetailView,
  caseDetail: CaseDetailView | null,
): boolean {
  if (detail.startedAt === null && detail.status !== 'completed') {
    return false;
  }
  if (
    nonEmpty(detail.binding['resumedFromRunId']) !== null ||
    nonEmpty(detail.input['resumedFromRunId']) !== null ||
    detail.input['contextMode'] === 'delta'
  ) {
    return false;
  }
  if (detail.input['inlinePeerAsk'] === true || detail.input['independentBlind'] === true) {
    return false;
  }

  const triggerPost =
    detail.triggerPostId !== null && caseDetail
      ? caseDetail.posts.find((p) => p.id === detail.triggerPostId)
      : undefined;
  const template = caseDetail?.template ?? 'single';
  const { stage, via } = resolveNormalizedStageAndVia({
    runInput: detail.input,
    triggerPost,
    template,
    purpose: detail.purpose,
  });
  const tc =
    detail.input['turnContext'] && typeof detail.input['turnContext'] === 'object'
      ? (detail.input['turnContext'] as Record<string, unknown>)
      : undefined;
  const solicitId =
    typeof tc?.['solicitPostId'] === 'number'
      ? (tc['solicitPostId'] as number)
      : detail.triggerPostId;
  const solicitPost =
    solicitId !== null && caseDetail
      ? caseDetail.posts.find((p) => p.id === solicitId)
      : undefined;
  const turnSpec = compileRunTurnSpec({
    template,
    independentReview: caseDetail?.config['independentReview'] === true,
    memberId: detail.memberId,
    access: detail.access,
    rawStage: stage,
    rawVia: via,
    purpose: detail.purpose,
    resumeKind: typeof detail.input['resumeKind'] === 'string' ? detail.input['resumeKind'] : null,
    solicitIndependentReview:
      solicitPost ? solicitPost.payload['independentReview'] === true : undefined,
    runIndependentBlind:
      typeof detail.input['independentBlind'] === 'boolean'
        ? (detail.input['independentBlind'] as boolean)
        : undefined,
  });
  return (
    !turnSpec.blindIsolated &&
    turnSpec.via !== 'handover' &&
    turnSpec.via !== 'ask_reply'
  );
}
