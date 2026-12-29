// packages/sidecar/src/dispatch-parse.ts — Sidecar /v1/call 单发派发入参严格解析与归一化（禁静默丢弃非法类型）

import path from 'node:path';
import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  assertOptionalCaseRetention,
  assertOptionalConversationId,
  extractActorConversationId,
  inferDispatchDefaultPurpose,
  isLegacyCompatibleCanonicalIntent,
  normalizeSingleDispatch,
  resolveEffectiveWorkspaceOption,
  type CaseRetention,
  type CaseTemplate,
  type EphemeralTriState,
  type NormalizedSingleDispatch,
  type PeerToolApprovalRule,
  type RawCaseSourceInput,
  type RunAccess,
  type WorkerSlotSpec,
  type WorkspaceDispatchOption,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import type { AttachExistingWorktreeInput } from '@ovsr/drivers';

export const MAX_THREAD_TITLE_CHARS = 120;

export interface ResolveRunThreadTitleInput {
  readonly caseTitle?: string | null;
  readonly brief?: string | null;
  readonly caseId: string;
  readonly template: CaseTemplate | string;
  readonly alias?: string | null;
  readonly memberId?: string | null;
  readonly isBlindTurn?: boolean;
}

function normalizeInlineTitleSegment(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clipTitleChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * 统一派生 Codex 持久线程标题（总长 <= 120 字符）：
 * - 盲审轮（含 salon_blind 持久 seed）强制中性脱敏格式 `OVSR · ${template} · ${shortCase} · ${memberId}`（`shortCase` 剥离 `case-` 前缀后取前 8 位，空串兜底 `caseId.slice(0, 8)`），绝不暴露 brief 或敏感别名；
 * - 普通单发使用 caseTitle 或 brief 派生主标题；
 * - 普通多成员先为 ` · ${alias || memberId}` 预留长度，再裁剪主体确保总长 <= 120 字符。
 */
export function resolveRunThreadTitle(input: ResolveRunThreadTitleInput): string {
  const shortCase = input.caseId.replace(/^case-/, '').slice(0, 8) || input.caseId.slice(0, 8);
  const template = normalizeInlineTitleSegment(String(input.template || 'single')) || 'single';
  const memberId = normalizeInlineTitleSegment(input.memberId) || 'm1';

  if (input.isBlindTurn === true) {
    return clipTitleChars(`OVSR · ${template} · ${shortCase} · ${memberId}`, MAX_THREAD_TITLE_CHARS);
  }

  const baseTitle =
    normalizeInlineTitleSegment(input.caseTitle) ||
    normalizeInlineTitleSegment(input.brief) ||
    `OVSR · ${template} · ${shortCase}`;

  if (template === 'single') {
    return clipTitleChars(baseTitle, MAX_THREAD_TITLE_CHARS);
  }

  const label = normalizeInlineTitleSegment(input.alias) || memberId;
  const suffix = ` · ${label}`;
  if (suffix.length >= MAX_THREAD_TITLE_CHARS) {
    return clipTitleChars(label, MAX_THREAD_TITLE_CHARS);
  }
  const maxBaseLen = MAX_THREAD_TITLE_CHARS - suffix.length;
  return `${clipTitleChars(baseTitle, maxBaseLen)}${suffix}`;
}

/** 从项目根目录推导 Codex Desktop 项目兜底名称（仅在路径精确/最长祖先均未命中且唯一时兜底）。 */
export function deriveFallbackProjectName(projectRoot: string | null | undefined): string | undefined {
  if (typeof projectRoot !== 'string') return undefined;
  const cleaned = projectRoot.trim().replace(/[\\/]+$/, '');
  if (cleaned.length === 0) return undefined;
  const base = path.basename(cleaned).trim();
  return base.length > 0 && base !== '.' && base !== '..' ? base : undefined;
}

export interface ExpectedLockedCheckout {
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly sourceCheckoutRoot?: string;
}

export interface LaunchRunRequest {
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
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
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
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly sessionResetReason?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

export interface StartSingleCaseLaunchMeta {
  readonly ephemeralTriState: EphemeralTriState;
  readonly ephemeral?: boolean;
  readonly cwd: string;
  readonly cwdRel: string;
  readonly workerId?: string;
  readonly workerInstanceId?: string;
  readonly threadId?: string;
  readonly projectName?: string;
  readonly fallbackProjectName?: string;
  readonly threadTitle?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly checkoutKey?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly worktree?: WorktreeAttachment;
  readonly reuseWorktree?: AttachExistingWorktreeInput;
  readonly expectedLockedCheckout?: ExpectedLockedCheckout;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly directivePostId?: number;
  readonly resumeMessage?: string;
  readonly isMultiMember?: boolean;
  readonly inlinePeerActive?: boolean;
  readonly allowedAskTargets?: readonly string[];
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly deadlineAt?: number;
  readonly injectSavepointError?: () => void;
}

function readStrictOptStr(
  obj: Record<string, unknown>,
  key: string,
  options: { readonly allowEmpty?: boolean } = {},
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为字符串。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  const trimmed = obj[key].trim();
  if (trimmed.length === 0) {
    if (options.allowEmpty) return undefined;
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为非空字符串。`, {
      reason: 'invalid_field_value',
      details: { field: key },
    });
  }
  return trimmed;
}

function readStrictOptNum(obj: Record<string, unknown>, key: string): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为有限数字。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  return obj[key];
}

function readStrictOptBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (typeof obj[key] !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为布尔值。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  return obj[key];
}

function readStrictOptStringArray(
  obj: Record<string, unknown>,
  key: string,
): readonly string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  if (!Array.isArray(obj[key])) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 必须为字符串数组。`, {
      reason: 'invalid_field_type',
      details: { field: key },
    });
  }
  const out: string[] = [];
  for (const item of obj[key] as unknown[]) {
    if (typeof item !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${key} 的每项必须为字符串。`, {
        reason: 'invalid_field_type',
        details: { field: key },
      });
    }
    out.push(item);
  }
  return out;
}

const ALLOWED_WORKSPACE_OPT_KEYS = new Set(['mode', 'workspaceId', 'scope']);

function parseWorkspaceOption(value: unknown): WorkspaceDispatchOption | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 workspace 必须为 JSON 对象。', {
      reason: 'invalid_workspace_option',
    });
  }
  const obj = value as Record<string, unknown>;
  const unknownKeys = Object.keys(obj).filter((k) => !ALLOWED_WORKSPACE_OPT_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 workspace 包含未授权键：${unknownKeys.join(', ')}`,
      { reason: 'invalid_workspace_option', details: { unknownKeys } },
    );
  }
  const mode = readStrictOptStr(obj, 'mode');
  if (mode !== undefined && mode !== 'direct' && mode !== 'worktree' && mode !== 'reuse') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 workspace.mode：${String(obj['mode'])}`,
      { reason: 'invalid_workspace_mode' },
    );
  }
  const wsId = readStrictOptStr(obj, 'workspaceId');
  const wsScope = readStrictOptStringArray(obj, 'scope');
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(wsId ? { workspaceId: wsId } : {}),
    ...(wsScope !== undefined ? { scope: wsScope } : {}),
  };
}

/** 解析并归一化单发 dispatch 入参（直连 IPC 同样严格类型校验，严禁静默丢弃非法字段）。 */
export function parseSingleDispatchPlan(
  input: Record<string, unknown>,
  actor?: Readonly<Record<string, unknown>>,
  options?: {
    readonly resolvedSlot?: WorkerSlotSpec;
    readonly adapterOverride?: string;
    readonly inferredSlotId?: string;
    readonly purposeOverride?: string;
    readonly allowLegacyMaxRuns?: boolean;
  },
): {
  readonly plan: NormalizedSingleDispatch;
  readonly inputPayload: Record<string, unknown>;
  readonly commonLaunchMeta: Omit<
    StartSingleCaseLaunchMeta,
    'cwd' | 'cwdRel' | 'worktree' | 'reuseWorktree'
  >;
} {
  const effectiveRawWs = resolveEffectiveWorkspaceOption(input);
  const workspaceOpt = parseWorkspaceOption(
    effectiveRawWs !== null ? effectiveRawWs : input['workspace'],
  );
  const actorObj = actor ? (actor as Record<string, unknown>) : {};
  const slot = options?.resolvedSlot;
  const explicitBrief = readStrictOptStr(input, 'brief', { allowEmpty: true });
  const explicitPrompt = readStrictOptStr(input, 'prompt', { allowEmpty: true });
  if (explicitBrief !== undefined && explicitPrompt !== undefined && explicitBrief !== explicitPrompt) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '字段 brief 与 prompt 冲突，请仅传其一或保持一致。',
      { reason: 'conflicting_brief_prompt' },
    );
  }
  const rawBrief = explicitBrief ?? explicitPrompt ?? '';
  const explicitAdapter = readStrictOptStr(input, 'adapter');
  const explicitWorkerId = readStrictOptStr(input, 'workerId');
  const explicitProfile = readStrictOptStr(input, 'profile');
  const effectiveSlotId = explicitWorkerId ?? explicitProfile ?? options?.inferredSlotId;
  const isCanonicalDriverSlot =
    !slot &&
    effectiveSlotId !== undefined &&
    (CANONICAL_DRIVER_IDS as readonly string[]).includes(effectiveSlotId);
  if (isCanonicalDriverSlot && explicitAdapter && explicitAdapter !== effectiveSlotId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `profile/workerId(${effectiveSlotId}) 与显式 adapter(${explicitAdapter}) 不一致。`,
      {
        reason: 'adapter_slot_mismatch',
        details: { slotId: effectiveSlotId, adapter: explicitAdapter },
      },
    );
  }
  const effectiveAdapter = isCanonicalDriverSlot
    ? effectiveSlotId
    : (options?.adapterOverride ?? slot?.adapter ?? explicitAdapter);
  const explicitPurpose = readStrictOptStr(input, 'purpose');
  const inferredPurpose = inferDispatchDefaultPurpose({
    explicitPurpose: explicitPurpose ?? options?.purposeOverride,
    slotId: effectiveSlotId,
    hasResolvedSlot: Boolean(slot),
    explicitAdapter: effectiveAdapter,
  });
  const explicitModel = readStrictOptStr(input, 'model');
  const explicitEffort = readStrictOptStr(input, 'thoughtLevel');
  const explicitMode = readStrictOptStr(input, 'mode');
  const explicitMemScope =
    input['memoryScope'] === null ? null : readStrictOptStr(input, 'memoryScope');

  const explicitRetention: CaseRetention | undefined = assertOptionalCaseRetention(input['retention']);
  const mergedSource = resolveMergedSingleSourceSelection(input);
  const plan = normalizeSingleDispatch({
    brief: rawBrief,
    adapter: effectiveAdapter,
    workerId: explicitWorkerId ?? (explicitProfile ? undefined : options?.inferredSlotId),
    profile: explicitProfile,
    purpose: inferredPurpose,
    title: readStrictOptStr(input, 'title', { allowEmpty: true }),
    retention: explicitRetention,
    maxRuns: readStrictOptNum(input, 'maxRuns'),
    ephemeral: readStrictOptBool(input, 'ephemeral'),
    threadId: readStrictOptStr(input, 'threadId'),
    memoryScope: explicitMemScope,
    hermesHome: readStrictOptStr(input, 'hermesHome'),
    entryPaths: readStrictOptStringArray(input, 'entryPaths'),
    imagePaths: readStrictOptStringArray(input, 'imagePaths'),
    scope: readStrictOptStringArray(input, 'scope'),
    sourceRunId: mergedSource.sourceRunId,
    sourceMode: mergedSource.sourceMode,
    sources: mergedSource.sources,
    isolation: readStrictOptStr(input, 'isolation') as 'direct' | 'worktree' | undefined,
    workspace: workspaceOpt,
    resumeSessionId: readStrictOptStr(input, 'resumeSessionId'),
    sessionId: readStrictOptStr(input, 'sessionId'),
    keepSessionDir: readStrictOptBool(input, 'keepSessionDir'),
    model: explicitModel,
    thoughtLevel: explicitEffort,
    mode: explicitMode,
    sessionKey: readStrictOptStr(input, 'sessionKey', { allowEmpty: true }),
    memoryKey: readStrictOptStr(input, 'memoryKey', { allowEmpty: true }),
    actorSubject:
      readStrictOptStr(input, 'actorSubject', { allowEmpty: true }) ??
      readStrictOptStr(actorObj, 'subject', { allowEmpty: true }),
    conversationId:
      assertOptionalConversationId(input['conversationId'], 'conversationId') ??
      extractActorConversationId(actor) ??
      undefined,
  }, { allowLegacyMaxRuns: options?.allowLegacyMaxRuns });

  const effectiveModel = plan.model ?? (slot?.model ?? undefined);
  const effectiveEffort = plan.thoughtLevel ?? (slot?.effort ?? undefined);
  const effectiveMode = plan.mode ?? (slot?.mode ?? undefined);
  const effectiveMemScope =
    plan.memoryScope !== undefined ? plan.memoryScope : slot?.memoryScope;

  const inputPayload: Record<string, unknown> = {
    brief: plan.brief,
    ephemeralTriState: plan.ephemeralTriState,
    ...(plan.ephemeralTriState === 'ephemeral'
      ? { ephemeral: true }
      : plan.ephemeralTriState === 'persistent'
        ? { ephemeral: false }
        : {}),
    ...(plan.threadId ? { threadId: plan.threadId } : {}),
    ...(plan.workerId ? { workerId: plan.workerId } : {}),
    ...(effectiveMemScope !== undefined ? { memoryScope: effectiveMemScope } : {}),
    ...(plan.hermesHome ? { hermesHome: plan.hermesHome } : {}),
    ...(plan.entryPaths ? { entryPaths: [...plan.entryPaths] } : {}),
    ...(plan.imagePaths ? { imagePaths: [...plan.imagePaths] } : {}),
    ...(plan.scope ? { scope: [...plan.scope] } : {}),
    ...(plan.sourceRunId ? { sourceRunId: plan.sourceRunId } : {}),
    ...(plan.sourceMode ? { sourceMode: plan.sourceMode } : {}),
    workspaceMode: plan.workspaceMode,
    ...(plan.workspaceId ? { workspaceId: plan.workspaceId } : {}),
    ...(plan.resumeSessionId ? { resumeSessionId: plan.resumeSessionId } : {}),
    ...(plan.sessionId ? { sessionId: plan.sessionId } : {}),
    ...(plan.keepSessionDir !== undefined ? { keepSessionDir: plan.keepSessionDir } : {}),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveEffort ? { thoughtLevel: effectiveEffort } : {}),
    ...(effectiveMode ? { mode: effectiveMode } : {}),
  };

  const commonLaunchMeta = {
    ephemeralTriState: plan.ephemeralTriState,
    ...(plan.workerId ? { workerId: plan.workerId } : {}),
    ...(plan.threadId ? { threadId: plan.threadId } : {}),
    ...(effectiveMemScope !== undefined ? { memoryScope: effectiveMemScope } : {}),
    ...(plan.hermesHome ? { hermesHome: plan.hermesHome } : {}),
    entryPaths: plan.entryPaths,
    imagePaths: plan.imagePaths,
    scope: plan.scope,
    sourceRunId: plan.sourceRunId,
    sourceMode: plan.sourceMode,
    resumeSessionId: plan.resumeSessionId,
    sessionId: plan.sessionId,
    keepSessionDir: plan.keepSessionDir,
    model: effectiveModel,
    thoughtLevel: effectiveEffort,
    mode: effectiveMode,
  };

  return { plan, inputPayload, commonLaunchMeta };
}

/** 从历史 control(start) 帖恢复幂等重放所需的默认 adapter、旧版 purpose 与默认槽位（显式入参严禁覆盖）。 */
export function resolveDispatchReplayOverrides(params: {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly storedIntent: string;
  readonly rawExplicitAdapter?: string;
  readonly rawExplicitPurpose?: string;
  readonly rawProfile?: string;
  readonly rawWorkerId?: string;
  readonly inferredDefaultSlotId?: string;
}): {
  readonly adapterOverride?: string;
  readonly purposeOverride?: string;
  readonly inferredSlotId?: string;
} {
  const {
    payload,
    storedIntent,
    rawExplicitAdapter,
    rawExplicitPurpose,
    rawProfile,
    rawWorkerId,
    inferredDefaultSlotId,
  } = params;
  const origIntentObj =
    payload['intent'] && typeof payload['intent'] === 'object' && !Array.isArray(payload['intent'])
      ? (payload['intent'] as Record<string, unknown>)
      : undefined;
  const origMembers = Array.isArray(origIntentObj?.['members'])
    ? (origIntentObj!['members'] as Array<Record<string, unknown>>)
    : undefined;
  let storedAdapter: string | undefined =
    typeof origIntentObj?.['adapter'] === 'string'
      ? (origIntentObj['adapter'] as string)
      : typeof origMembers?.[0]?.['adapter'] === 'string'
        ? (origMembers[0]!['adapter'] as string)
        : undefined;
  let storedWorkerId: string | undefined =
    typeof origIntentObj?.['workerId'] === 'string'
      ? (origIntentObj['workerId'] as string)
      : typeof origMembers?.[0]?.['workerId'] === 'string'
        ? (origMembers[0]!['workerId'] as string)
        : undefined;
  let storedProfile: string | undefined =
    typeof origIntentObj?.['profile'] === 'string' ? (origIntentObj['profile'] as string) : undefined;
  let storedPurpose: string | undefined;
  if (storedIntent) {
    try {
      const parsedStored = JSON.parse(storedIntent) as Record<string, unknown>;
      if (!storedAdapter && typeof parsedStored['adapter'] === 'string') {
        storedAdapter = parsedStored['adapter'];
      }
      if (!storedWorkerId && typeof parsedStored['workerId'] === 'string') {
        storedWorkerId = parsedStored['workerId'];
      }
      if (!storedProfile && typeof parsedStored['profile'] === 'string') {
        storedProfile = parsedStored['profile'];
      }
      if (typeof parsedStored['purpose'] === 'string') {
        storedPurpose = parsedStored['purpose'];
      }
    } catch {
      // 忽略解析异常
    }
  }
  const hasRecordedExplicitAdapter =
    origIntentObj !== undefined && Object.prototype.hasOwnProperty.call(origIntentObj, 'explicitAdapter');
  const recordedExplicitAdapter = hasRecordedExplicitAdapter
    ? (typeof origIntentObj!['explicitAdapter'] === 'string' ? origIntentObj!['explicitAdapter'] : undefined)
    : undefined;
  const effectiveReplaySlotId = rawWorkerId ?? rawProfile;
  const storedSlotId = storedWorkerId ?? storedProfile;
  const slotChanged =
    effectiveReplaySlotId !== undefined && effectiveReplaySlotId !== storedSlotId;
  const canRestoreStoredAdapter =
    Boolean(storedAdapter) &&
    !slotChanged &&
    (hasRecordedExplicitAdapter ? rawExplicitAdapter === recordedExplicitAdapter : !rawExplicitAdapter);
  const hasRecordedExplicitPurpose =
    origIntentObj !== undefined &&
    Object.prototype.hasOwnProperty.call(origIntentObj, 'explicitPurpose');
  const canRestoreLegacyDefaultPurpose =
    !hasRecordedExplicitPurpose && !rawExplicitPurpose && storedPurpose === 'consult';
  const replayInferredSlotId =
    inferredDefaultSlotId &&
    (storedWorkerId === inferredDefaultSlotId || storedProfile === inferredDefaultSlotId)
      ? inferredDefaultSlotId
      : undefined;

  return {
    ...(canRestoreStoredAdapter ? { adapterOverride: storedAdapter } : {}),
    ...(canRestoreLegacyDefaultPurpose ? { purposeOverride: 'consult' } : {}),
    ...(replayInferredSlotId ? { inferredSlotId: replayInferredSlotId } : {}),
  };
}

/** 校验单发同号幂等重放意图（含历史 65..100 与 W1 历史无 members case(start) 忽略 config.maxRuns 兼容）。 */
export function matchesSingleDispatchReplayIntent(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly storedIntent: string;
  readonly storedPayload?: Readonly<Record<string, unknown>>;
  readonly replayOverrides: ReturnType<typeof resolveDispatchReplayOverrides>;
  readonly legacyConfigMaxRunsCompat?: {
    readonly hasLiftedConfigMaxRuns: boolean;
    readonly legacyUnliftedMaxRuns: unknown;
  };
}): boolean {
  const { input, actor, storedIntent, storedPayload, replayOverrides, legacyConfigMaxRunsCompat } = params;
  const replayParsed = parseSingleDispatchPlan(input, actor, {
    ...replayOverrides,
    allowLegacyMaxRuns: true,
  });
  if (isLegacyCompatibleCanonicalIntent(storedIntent, replayParsed.plan.canonicalIntent)) {
    return true;
  }
  const storedIntentMeta =
    storedPayload?.['intent'] &&
    typeof storedPayload['intent'] === 'object' &&
    !Array.isArray(storedPayload['intent'])
      ? (storedPayload['intent'] as Readonly<Record<string, unknown>>)
      : null;
  if (
    !legacyConfigMaxRunsCompat?.hasLiftedConfigMaxRuns ||
    storedIntentMeta?.['strictMaxRunsIntent'] === true
  ) {
    return false;
  }
  const legacyInput: Record<string, unknown> = { ...input };
  if (legacyConfigMaxRunsCompat.legacyUnliftedMaxRuns === undefined) {
    delete legacyInput['maxRuns'];
  } else {
    legacyInput['maxRuns'] = legacyConfigMaxRunsCompat.legacyUnliftedMaxRuns;
  }
  const legacyParsed = parseSingleDispatchPlan(legacyInput, actor, {
    ...replayOverrides,
    allowLegacyMaxRuns: true,
  });
  return isLegacyCompatibleCanonicalIntent(storedIntent, legacyParsed.plan.canonicalIntent);
}

/** 合并并跨层互斥校验 single 无 members 入口中顶层与 config 的 sources / sourceRunId / sourceMode。 */
export function resolveMergedSingleSourceSelection(input: Record<string, unknown>): {
  readonly sources?: readonly RawCaseSourceInput[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
} {
  const rawCfg =
    input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? (input['config'] as Record<string, unknown>)
      : null;
  const topSources = input['sources'];
  const cfgSources = rawCfg ? rawCfg['sources'] : undefined;
  const topRunId = readStrictOptStr(input, 'sourceRunId');
  const cfgRunId = rawCfg ? readStrictOptStr(rawCfg, 'sourceRunId') : undefined;
  const topMode = readStrictOptStr(input, 'sourceMode') as 'default' | 'changes' | undefined;
  const cfgMode = rawCfg
    ? (readStrictOptStr(rawCfg, 'sourceMode') as 'default' | 'changes' | undefined)
    : undefined;

  if (topSources !== undefined && cfgSources !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顶层 sources 与 config.sources 不可同时传入，请仅传一处。',
      { reason: 'conflicting_source_inputs' },
    );
  }
  if (topRunId !== undefined && cfgRunId !== undefined && topRunId !== cfgRunId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顶层 sourceRunId 与 config.sourceRunId 冲突，请仅传一处或保持一致。',
      { reason: 'conflicting_source_inputs' },
    );
  }
  if (topMode !== undefined && cfgMode !== undefined && topMode !== cfgMode) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顶层 sourceMode 与 config.sourceMode 冲突，请仅传一处或保持一致。',
      { reason: 'conflicting_source_inputs' },
    );
  }
  const mergedSources = (topSources ?? cfgSources) as readonly RawCaseSourceInput[] | undefined;
  const mergedRunId = topRunId ?? cfgRunId;
  const mergedMode = topMode ?? cfgMode;
  if (mergedSources !== undefined && (mergedRunId !== undefined || mergedMode !== undefined)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'sources[] 与 sourceRunId / sourceMode 互斥，禁止跨顶层与 config 同时传入。',
      { reason: 'conflicting_source_inputs' },
    );
  }
  return {
    ...(mergedSources !== undefined ? { sources: mergedSources } : {}),
    ...(mergedRunId !== undefined ? { sourceRunId: mergedRunId } : {}),
    ...(mergedMode !== undefined ? { sourceMode: mergedMode } : {}),
  };
}

/** 统一提升并校验 single 无 members case(start) 的 config 字段（含跨层来源互斥）。 */
export function mergeSingleCaseStartConfigInput(input: Record<string, unknown>): {
  readonly singleInput: Record<string, unknown>;
  readonly hasConfigMaxRuns: boolean;
} {
  const effectiveWs = resolveEffectiveWorkspaceOption(input);
  const rawCfg =
    input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? (input['config'] as Record<string, unknown>)
      : null;
  const mergedSource = resolveMergedSingleSourceSelection(input);
  const hasConfigImgs =
    rawCfg !== null &&
    Object.prototype.hasOwnProperty.call(rawCfg, 'imagePaths') &&
    rawCfg['imagePaths'] !== undefined;
  const hasConfigMaxRuns =
    rawCfg !== null &&
    Object.prototype.hasOwnProperty.call(rawCfg, 'maxRuns') &&
    rawCfg['maxRuns'] !== undefined;
  const hasConfigRetention =
    rawCfg !== null &&
    Object.prototype.hasOwnProperty.call(rawCfg, 'retention') &&
    rawCfg['retention'] !== undefined;
  if (
    hasConfigRetention &&
    input['retention'] !== undefined &&
    input['retention'] !== rawCfg!['retention']
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顶层 retention 与 config.retention 冲突，请仅传一处或保持一致。',
      { reason: 'conflicting_retention' },
    );
  }
  const needsMerge =
    effectiveWs !== null ||
    hasConfigImgs ||
    hasConfigMaxRuns ||
    hasConfigRetention ||
    mergedSource.sources !== undefined ||
    mergedSource.sourceRunId !== undefined ||
    mergedSource.sourceMode !== undefined;
  if (!needsMerge) {
    return { singleInput: input, hasConfigMaxRuns: false };
  }
  const remainingConfig: Record<string, unknown> = rawCfg ? { ...rawCfg } : {};
  delete remainingConfig['sources'];
  delete remainingConfig['sourceRunId'];
  delete remainingConfig['sourceMode'];
  delete remainingConfig['retention'];
  return {
    singleInput: {
      ...input,
      ...(rawCfg ? { config: remainingConfig } : {}),
      ...(effectiveWs !== null ? { workspace: effectiveWs } : {}),
      ...(hasConfigImgs ? { imagePaths: rawCfg!['imagePaths'] } : {}),
      ...(hasConfigMaxRuns ? { maxRuns: rawCfg!['maxRuns'] } : {}),
      ...(hasConfigRetention ? { retention: rawCfg!['retention'] } : {}),
      ...(mergedSource.sources !== undefined ? { sources: mergedSource.sources } : {}),
      ...(mergedSource.sourceRunId !== undefined ? { sourceRunId: mergedSource.sourceRunId } : {}),
      ...(mergedSource.sourceMode !== undefined ? { sourceMode: mergedSource.sourceMode } : {}),
    },
    hasConfigMaxRuns,
  };
}
