// packages/sidecar/src/session-reuse-helpers.ts — 会话复用纯辅助函数与 salon_blind 广播选中 seed 校验（B6）

import path from 'node:path';
import {
  CODEX_ADAPTER_ID,
  compileRunTurnSpec,
  decodeCodexSandboxValue,
  isConfigModeDecision,
  isEphemeralRun,
  isMemberEligibleForInitialCaseThread,
  normalizeCodexSandboxMode,
  resolveRunResumeKind,
  sanitizeCodexSandboxDetail,
  type CaseTemplate,
  type RunAccess,
} from '@ovsr/protocol';
import {
  classifyUnsafeLocalPath,
  foldFrozenCwdKey,
  foldPathKey,
  isExtendedLocalDrivePath,
  isNativeAbsoluteLocalPath,
  normalizeWinPath,
  realpathSafe,
  type RealpathResolver,
} from '@ovsr/platform';
import type { CaseDetailView, PostView, RunDetailView } from '@ovsr/store';
import type { SessionFingerprint } from './session-reuse.ts';

export function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export interface NormalizeDeliveredImageDedupKeyOptions {
  /** 解析相对图片路径所锚定的工作区目录（缺失时返回带 `rel:` 前缀的词法规范键，避免与绝对物理键混淆）。 */
  readonly workspaceDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly resolveReal?: RealpathResolver;
}

export interface ResolvedImageIdentity {
  /** 用于 deliveredImageKeys 与去重集合比对的规范物理键（非本机/跨平台合成场景为词法折叠键）。 */
  readonly dedupKey: string;
  /**
   * 仅在本机平台（platform === process.platform）且通过全部安全守卫时产出规范物理绝对路径，
   * 供 prepareV6WorkerPromptContext 同步写入 ImageAttachmentSpec.absPath，确保 ACP 实际读图与记账身份恒一致。
   */
  readonly physicalAbsPath?: string;
}

function isAbsoluteImagePath(rawPath: string, platform: NodeJS.Platform): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(rawPath) ||
    isExtendedLocalDrivePath(rawPath) ||
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    rawPath.startsWith('/') ||
    (platform === 'win32' && rawPath.startsWith('\\'))
  );
}

function isWinDriveRootRelativePath(rawPath: string): boolean {
  // 匹配单斜杠/单反斜杠开头的 Windows 当前盘根相对路径（严格排除 UNC '//' / '\\' 与混合斜杠 '/\' / '\/'）
  return /^[/\\](?![/\\])/.test(rawPath);
}

/**
 * 解析图片附件的去重键与本机物理绝对路径（单源供 session-reuse-worker.ts 与 worker-context.ts 共享）：
 * - 对空串及任一阶段（原始输入 / 当前盘解析结果 / realpath 后目标 / workspaceDir / 解析路径）命中 UNC、设备路径（`\\.\...`）或 NTFS ADS 的不安全路径一律返回 `null`，
 *   避免设备路径被词法折叠剥前缀后在去重预滤阶段被静默吞掉；
 * - 原生 win32 下单斜杠/单反斜杠当前盘根相对路径（如 `\shots\screen.png`、`/shots/screen.png`）与 agy-acp-images.ts 对齐，先按当前盘 `path.resolve` 再过守卫与 `realpathSafe`；
 * - 合法绝对路径（含 `\\?\C:\...`）：按本机平台与语法守卫解析 realpath 后经词法折叠（跨平台合成路径不误调本机 realpath）；
 * - 相对工作区路径：提供 workspaceDir 时锚定工作区规范解析后再解析 realpath 并折叠；缺失时返回带 `rel:` 前缀的词法规范键。
 */
export function resolveDeliveredImageIdentity(
  rawPath: string,
  options: NormalizeDeliveredImageDedupKeyOptions = {},
): ResolvedImageIdentity | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  const platform = options.platform ?? process.platform;
  const { resolveReal } = options;

  if (classifyUnsafeLocalPath(trimmed, platform) !== null) {
    return null;
  }

  // 禁止 Windows 驱动器相对路径（如 `C:shot.png`），交由加载器按 invalid_image 拒收
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    return null;
  }

  if (isAbsoluteImagePath(trimmed, platform)) {
    const isNativeWinDriveRootRel =
      platform === 'win32' &&
      process.platform === 'win32' &&
      isWinDriveRootRelativePath(trimmed);
    const resolvedNative = isNativeWinDriveRootRel ? path.resolve(trimmed) : trimmed;
    if (isNativeWinDriveRootRel && classifyUnsafeLocalPath(resolvedNative, platform) !== null) {
      return null;
    }
    const shouldResolveReal =
      platform === process.platform && isNativeAbsoluteLocalPath(resolvedNative, platform);
    const candidate = shouldResolveReal ? realpathSafe(resolvedNative, resolveReal) : resolvedNative;
    if (classifyUnsafeLocalPath(candidate, platform) !== null) {
      return null;
    }
    return {
      dedupKey: foldPathKey(normalizeWinPath(candidate), platform),
      ...(shouldResolveReal ? { physicalAbsPath: candidate } : {}),
    };
  }

  const wsDir = nonEmpty(options.workspaceDir);
  if (wsDir !== null) {
    if (classifyUnsafeLocalPath(wsDir, platform) !== null) {
      return null;
    }
    const shouldResolveReal =
      platform === process.platform && isNativeAbsoluteLocalPath(wsDir, platform);
    if (shouldResolveReal) {
      const realWs = realpathSafe(wsDir, resolveReal);
      if (classifyUnsafeLocalPath(realWs, platform) !== null) {
        return null;
      }
      const joined = path.resolve(realWs, trimmed);
      if (classifyUnsafeLocalPath(joined, platform) !== null) {
        return null;
      }
      const realJoined = realpathSafe(joined, resolveReal);
      if (classifyUnsafeLocalPath(realJoined, platform) !== null) {
        return null;
      }
      return {
        dedupKey: foldPathKey(normalizeWinPath(realJoined), platform),
        physicalAbsPath: realJoined,
      };
    }
    const baseNorm = foldFrozenCwdKey(wsDir, platform, resolveReal);
    const slashRel = trimmed.replaceAll('\\', '/');
    const joinedPosix = path.posix.join(baseNorm, slashRel);
    if (classifyUnsafeLocalPath(joinedPosix, platform) !== null) {
      return null;
    }
    return {
      dedupKey: foldPathKey(normalizeWinPath(joinedPosix), platform),
    };
  }

  const slashRel = trimmed.replaceAll('\\', '/');
  const normRel = path.posix.normalize(slashRel).replace(/^\.\//, '');
  const relKey = platform === 'win32' ? normRel.toLowerCase() : normRel;
  return { dedupKey: `rel:${relKey}` };
}

/** 统一计算 deliveredImagePaths 去重规范键（委派 resolveDeliveredImageIdentity）。 */
export function normalizeDeliveredImageDedupKey(
  rawPath: string,
  options: NormalizeDeliveredImageDedupKeyOptions = {},
): string | null {
  return resolveDeliveredImageIdentity(rawPath, options)?.dedupKey ?? null;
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
    const rawDecision = modeDiag?.['decision'];
    const modeDecision = isConfigModeDecision(rawDecision) ? rawDecision : null;
    const runtimeDrifted = modeDiag?.['runtimeDrifted'] === true;
    const effectiveMode =
      params.effectiveMode === null ? null : (nonEmpty(params.effectiveMode) ?? 'auto');

    // 1. 协商落定后运行期出现真实模式漂移，无论原决策为何均强制冷启
    if (runtimeDrifted) {
      return 'observed_policy_drift';
    }

    // 2. 存在新结构化决策字段时严格按三事实裁决（不以最终 observed === requested 掩盖 rpc_failed，
    //    亦不以运行期刷新/清空后的最终展示列表否定协商期已确证的 readonly_option_unsupported）
    if (modeDecision !== null) {
      if (modeDecision === 'rpc_failed' || modeDecision === 'observed_mismatch') {
        return 'observed_policy_drift';
      }
      if (modeDecision === 'host_default_preserved') {
        return effectiveMode === null ? null : 'observed_policy_drift';
      }
      if (modeDecision === 'readonly_skipped' || modeDecision === 'readonly_option_unsupported') {
        return params.prior.access === 'read' && params.access === 'read'
          ? null
          : 'observed_policy_drift';
      }
    }

    // 3. 历史旧行（缺 decision）双向兼容与 applied/option_missing 常规比对：
    //    - 无失配证据旧行绝不因缺新字段而被单独判为漂移；
    //    - 存在实际失配证据旧行绝不获只读豁免，继续冷启落 observed_policy_drift；
    //    - 无 host_default_preserved 决策的旧行按 'auto' 执行，不得复用给显式 mode: null 新轮。
    if (effectiveMode === null) {
      return 'observed_policy_drift';
    }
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

function hasPriorExplicitNullModeSemantics(
  prior: RunDetailView,
  caseDetail: CaseDetailView,
): boolean {
  const binding = prior.binding;
  const modeDiag = asRecord(asRecord(binding['configDiagnostics'])?.['mode']);
  const decision = modeDiag?.['decision'];
  if (decision === 'host_default_preserved') return true;
  if (isConfigModeDecision(decision)) return false;
  const cfgReq = asRecord(asRecord(binding['config'])?.['requested']);
  if (cfgReq && Object.prototype.hasOwnProperty.call(cfgReq, 'mode')) {
    if (cfgReq['mode'] === null) return true;
    if (nonEmpty(cfgReq['mode']) !== null) return false;
  }
  if (Object.prototype.hasOwnProperty.call(prior.input, 'mode')) {
    if (prior.input['mode'] === null) return true;
    if (nonEmpty(prior.input['mode']) !== null) return false;
  }
  if (prior.caseId === caseDetail.caseId) {
    const member = caseDetail.members.find((m) => m['id'] === prior.memberId);
    if (member && Object.prototype.hasOwnProperty.call(member, 'mode') && member['mode'] === null) {
      return true;
    }
  }
  return false;
}

export function extractPriorRunFingerprint(
  prior: RunDetailView,
  caseDetail: CaseDetailView,
): SessionFingerprint | null {
  const explicitNullMode = hasPriorExplicitNullModeSemantics(prior, caseDetail);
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
        mode:
          fp['mode'] === null
            ? explicitNullMode
              ? null
              : 'auto'
            : (nonEmpty(fp['mode']) ?? 'auto'),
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
  const mode = explicitNullMode
    ? null
    : (nonEmpty(prior.execution['mode']) ?? nonEmpty(prior.input['mode']) ?? 'auto');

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
 * 判定盲审运行（salon_blind / review / 独立盲审 consult，含新 isolatedBlind 与历史 isolatedBlindSeed）是否解锁复用（B6）：
 * - 非盲审阶段直接放行；
 * - salon_blind seed 在对应 gather 广播实际选中其 runId 时解锁；
 * - 新旧隔离盲审（isolatedBlind / isolatedBlindSeed）不解锁自动跨轮续聊，防盲审隔离被污染；
 * - 被后续临时重跑替代的旧 seed 永不解锁，确保自动预留与实际启动采用同一判定！
 */
function isNonBlindReviewRun(run: RunDetailView): boolean {
  const tc = run.input['turnContext'] as Record<string, unknown> | undefined;
  if (nonEmpty(tc?.['stage']) !== 'review') return false;
  if (
    run.input['independentBlind'] === true ||
    run.binding['isolatedBlindSeed'] === true ||
    run.binding['isolatedBlind'] === true
  ) {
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
): { readonly unlocked: boolean; readonly reason?: 'prior_blind_unpublished' | 'prior_blind_superseded' } {
  const priorTc = prior.input['turnContext'] as Record<string, unknown> | undefined;
  const priorStage = nonEmpty(priorTc?.['stage']);
  const priorIsIsolatedBlind =
    (priorStage === 'review' && !isNonBlindReviewRun(prior)) ||
    prior.binding['isolatedBlindSeed'] === true ||
    prior.binding['isolatedBlind'] === true;

  if (priorStage !== 'salon_blind' && !priorIsIsolatedBlind) return { unlocked: true };
  if (priorIsIsolatedBlind) {
    return { unlocked: false, reason: 'prior_blind_unpublished' };
  }

  const effectiveSolicitId =
    prior.triggerPostId ??
    (typeof priorTc?.['solicitPostId'] === 'number' && Number.isSafeInteger(priorTc['solicitPostId'])
      ? (priorTc['solicitPostId'] as number)
      : null);
  if (effectiveSolicitId === null) {
    return { unlocked: false, reason: 'prior_blind_unpublished' };
  }

  // 同事务正在发布的广播尚未落盘：精确核对本次选中的来源 Run ID 集合
  if (publishingSolicitPostId !== undefined && effectiveSolicitId === publishingSolicitPostId) {
    if (publishingSelectedRunIds !== undefined) {
      return publishingSelectedRunIds.has(prior.runId)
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
  const selectedRunIds = extractGatherSelectedRunIds(latestGather, posts);
  if (selectedRunIds.has(prior.runId)) {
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
  return !turnSpec.blindIsolated && turnSpec.via !== 'ask_reply';
}
