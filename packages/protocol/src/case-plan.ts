// packages/protocol/src/case-plan.ts — 4 模板 CasePlan 编译主入口（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import {
  LEGACY_MAX_CASE_RUNS,
  MAX_CASE_RUNS,
  canonicalIntent,
  normalizeValidatedEntryPaths,
  normalizeValidatedImagePaths,
  normalizeValidatedScope,
  normalizeValidatedSourceSelection,
  resolveEphemeralTriState,
  type WorkspaceDispatchMode,
} from './intent.ts';
import {
  normalizeValidatedSources,
  serializeSourcesForCanonicalIntent,
} from './sources.ts';
import {
  STANDBY_DEFAULT_MAX_RUNS,
  assertOptionalCaseRetention,
  validateStandbyEligibility,
} from './standby-policy.ts';
import type { CaseRetention } from './turn-spec-types.ts';
import { assertClosedKeys, compileCaseMembers } from './case-plan-members.ts';
import {
  ALLOWED_CASE_START_KEYS,
  ALLOWED_CONFIG_KEYS,
  PEER_MODES,
  PROTOCOL_VERSION,
  SALON_END_MODES,
  START_MODES,
  TEMPLATE_DEFAULTS,
  type CompiledCasePlan,
  type PeerMode,
  type RawCasePlanInput,
  type SalonEndMode,
  type StartMode,
} from './case-plan-types.ts';

export {
  MEMBER_ROLES,
  PEER_MODES,
  PROTOCOL_VERSION,
  SALON_END_MODES,
  START_MODES,
  type CompiledCaseMember,
  type CompiledCasePlan,
  type MemberRole,
  type PeerMode,
  type RawCaseMemberInput,
  type RawCasePlanInput,
  type SalonEndMode,
  type StartMode,
} from './case-plan-types.ts';

function readConfigOrTop<T>(
  config: Readonly<Record<string, unknown>> | undefined,
  top: Readonly<Record<string, unknown>>,
  key: string,
): T | undefined {
  if (config && Object.prototype.hasOwnProperty.call(config, key) && config[key] !== undefined) {
    return config[key] as T;
  }
  return top[key] as T | undefined;
}

function resolveProtocolVersion(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `protocolVersion 必须为非负安全整数，当前为 ${String(raw)}。`,
      { reason: 'invalid_protocol_version' },
    );
  }
  return raw;
}

/** 校验并编译 4 模板 CasePlan（封闭字段集、配置优先级、角色严分区与白名单约束）。 */
export function compileCasePlan(
  rawInput: RawCasePlanInput,
  options?: {
    readonly strict?: boolean;
    readonly defaultProtocolVersion?: number;
    readonly allowLegacyMaxRuns?: boolean;
  },
): CompiledCasePlan {
  if (!rawInput || typeof rawInput !== 'object') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'Case 计划入参必须为对象。');
  }
  const inputObj = rawInput as unknown as Record<string, unknown>;
  assertClosedKeys(inputObj, ALLOWED_CASE_START_KEYS, 'case.start');

  const configObj = rawInput.config;
  if (configObj !== undefined) {
    if (!configObj || typeof configObj !== 'object' || Array.isArray(configObj)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'config 必须为普通对象。');
    }
    assertClosedKeys(configObj, ALLOWED_CONFIG_KEYS, 'case.config');
  }

  const template = rawInput.template;
  const defaults = TEMPLATE_DEFAULTS[template];
  if (!defaults) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `不支持的模板：${String(template)}`, {
      reason: 'invalid_template',
    });
  }

  // 仅允许调用方经第二参数 options.strict 控制读历史库非严格模式，外部入参禁止绕过严格校验
  const strict = options?.strict ?? true;
  const rawPv = readConfigOrTop<number | null>(configObj, inputObj, 'protocolVersion');
  const protocolVersion =
    rawPv === undefined && options?.defaultProtocolVersion !== undefined
      ? resolveProtocolVersion(options.defaultProtocolVersion)
      : resolveProtocolVersion(rawPv);

  const hasProjectId = typeof rawInput.projectId === 'string' && rawInput.projectId.trim().length > 0;
  const hasProjectPath = [rawInput.projectPath, rawInput.cwd, rawInput.workspacePath, rawInput.targetPath].some(
    (v) => typeof v === 'string' && v.trim().length > 0,
  );
  if (hasProjectId && hasProjectPath) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'projectId 与 projectPath 互斥，禁止同时提供。', {
      reason: 'conflicting_workspace_selectors',
    });
  }

  const briefRaw = rawInput.brief ?? '';
  if (strict && (typeof rawInput.brief !== 'string' || briefRaw.trim().length < 1 || briefRaw.length > 32768)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'brief 必须为 1–32768 字符的非空字符串。', {
      reason: 'invalid_brief',
    });
  }
  const brief = briefRaw.trim();
  const title =
    typeof rawInput.title === 'string' && rawInput.title.trim().length > 0
      ? rawInput.title.trim()
      : brief.slice(0, 80);

  if (!Array.isArray(rawInput.members) || rawInput.members.length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'members 必须为非空数组。', { reason: 'members_required' });
  }
  if (rawInput.members.length < defaults.minMembers || rawInput.members.length > defaults.maxMembers) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `模板 ${template} 要求成员数为 ${defaults.minMembers}–${defaults.maxMembers}，当前为 ${rawInput.members.length}。`,
      { reason: 'invalid_member_count' },
    );
  }

  const rawRetention = readConfigOrTop<unknown>(configObj, inputObj, 'retention');
  const retention: CaseRetention = assertOptionalCaseRetention(rawRetention) ?? 'close';
  if (
    rawInput.retention !== undefined &&
    configObj &&
    Object.prototype.hasOwnProperty.call(configObj, 'retention') &&
    configObj['retention'] !== undefined &&
    rawInput.retention !== configObj['retention']
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顶层 retention 与 config.retention 冲突，请仅传一处或保持一致。',
      { reason: 'conflicting_retention' },
    );
  }

  const defaultMaxRuns =
    template === 'single' && retention === 'standby' ? STANDBY_DEFAULT_MAX_RUNS : defaults.maxRuns;
  const maxRuns = readConfigOrTop<number>(configObj, inputObj, 'maxRuns') ?? defaultMaxRuns;
  // 历史库读取（strict=false）与同号幂等重放（allowLegacyMaxRuns=true）保留历史 65..100 原预算，禁静默截断；新建严格限制 1..64
  const maxAllowedRuns =
    !strict || options?.allowLegacyMaxRuns === true ? LEGACY_MAX_CASE_RUNS : MAX_CASE_RUNS;
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > maxAllowedRuns) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `maxRuns 必须为 1–${maxAllowedRuns} 之间的整数。`,
      { reason: 'invalid_max_runs' },
    );
  }

  const maxReworks = readConfigOrTop<number>(configObj, inputObj, 'maxReworks') ?? 0;
  if (!Number.isInteger(maxReworks) || maxReworks < 0 || maxReworks > 16) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxReworks 必须为 0–16 之间的整数。', { reason: 'invalid_max_reworks' });
  }

  const startMode = readConfigOrTop<StartMode>(configObj, inputObj, 'startMode') ?? defaults.startMode;
  if (!START_MODES.includes(startMode)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 startMode：${String(startMode)}`, { reason: 'invalid_start_mode' });
  }

  const independentReviewRaw = readConfigOrTop<boolean>(configObj, inputObj, 'independentReview');
  if (independentReviewRaw !== undefined && typeof independentReviewRaw !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'independentReview 必须为布尔值。', { reason: 'invalid_independent_review' });
  }
  const independentReview = template === 'review_loop' ? true : (independentReviewRaw ?? defaults.independentReview);

  const peerMode = readConfigOrTop<PeerMode>(configObj, inputObj, 'peerMode') ?? defaults.peerMode;
  if (!PEER_MODES.includes(peerMode)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 peerMode：${String(peerMode)}`, { reason: 'invalid_peer_mode' });
  }

  const salonEndRaw = readConfigOrTop<SalonEndMode>(configObj, inputObj, 'salonEnd');
  if (salonEndRaw !== undefined && template !== 'salon') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'salonEnd 仅允许 salon 模板使用。', { reason: 'salon_end_only_for_salon' });
  }
  const salonEnd = template === 'salon' ? (salonEndRaw ?? (protocolVersion >= 1 ? 'unanimous' : 'explicit')) : undefined;
  if (salonEnd !== undefined && !SALON_END_MODES.includes(salonEnd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 salonEnd：${String(salonEnd)}`, { reason: 'invalid_salon_end' });
  }

  const maxRoundsRaw = readConfigOrTop<number | null>(configObj, inputObj, 'maxRounds');
  if (maxRoundsRaw !== undefined && maxRoundsRaw !== null && template !== 'salon') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxRounds 仅允许 salon 模板使用。', { reason: 'max_rounds_only_for_salon' });
  }
  let maxRounds: number | null | undefined;
  if (template === 'salon') {
    if (maxRoundsRaw === undefined || maxRoundsRaw === null) {
      maxRounds = null;
    } else if (!Number.isInteger(maxRoundsRaw) || maxRoundsRaw < 1 || maxRoundsRaw > 32) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxRounds 必须为 1–32 之间的整数。', { reason: 'invalid_max_rounds' });
    } else {
      maxRounds = maxRoundsRaw;
    }
  }

  const rawWsOpt = readConfigOrTop<unknown>(configObj, inputObj, 'workspace');
  let wsOpt: RawCasePlanInput['workspace'];
  if (rawWsOpt !== undefined) {
    if (!rawWsOpt || typeof rawWsOpt !== 'object' || Array.isArray(rawWsOpt)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'workspace 必须为对象。', {
        reason: 'invalid_workspace_option',
      });
    }
    const wsRecord = rawWsOpt as Record<string, unknown>;
    const allowedWsKeys = new Set(['mode', 'workspaceId', 'scope']);
    const unknownWsKeys = Object.keys(wsRecord).filter((k) => !allowedWsKeys.has(k));
    if (unknownWsKeys.length > 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `workspace 包含未授权字段：${unknownWsKeys.join(', ')}`,
        { reason: 'unknown_workspace_field', details: { unknownKeys: unknownWsKeys } },
      );
    }
    if (
      wsRecord['mode'] !== undefined &&
      wsRecord['mode'] !== 'direct' &&
      wsRecord['mode'] !== 'worktree' &&
      wsRecord['mode'] !== 'reuse'
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `workspace.mode 必须为 direct、worktree 或 reuse，当前为：${String(wsRecord['mode'])}`,
        { reason: 'invalid_workspace_mode' },
      );
    }
    if (wsRecord['workspaceId'] !== undefined && typeof wsRecord['workspaceId'] !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'workspace.workspaceId 必须为字符串。', {
        reason: 'invalid_workspace_id',
      });
    }
    wsOpt = wsRecord as RawCasePlanInput['workspace'];
  }
  const isoOpt = readConfigOrTop<'direct' | 'worktree'>(configObj, inputObj, 'isolation');
  if (isoOpt !== undefined && isoOpt !== 'direct' && isoOpt !== 'worktree') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效 isolation：${String(isoOpt)}`, {
      reason: 'invalid_workspace_mode',
    });
  }
  if (wsOpt?.mode !== undefined && isoOpt && wsOpt.mode !== isoOpt) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'isolation 与 workspace.mode 冲突。', { reason: 'conflicting_workspace_mode' });
  }
  const workspaceMode: WorkspaceDispatchMode = wsOpt?.mode ?? isoOpt ?? 'direct';
  const workspaceId = typeof wsOpt?.workspaceId === 'string' && wsOpt.workspaceId.trim().length > 0 ? wsOpt.workspaceId.trim() : undefined;
  if (workspaceMode === 'reuse' && !workspaceId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reuse 模式必须提供 workspaceId。', { reason: 'workspace_id_required' });
  }
  if (workspaceMode !== 'reuse' && workspaceId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '仅 reuse 模式允许提供 workspaceId。', { reason: 'workspace_id_only_for_reuse' });
  }

  const topScope = normalizeValidatedScope(readConfigOrTop<readonly string[]>(configObj, inputObj, 'scope'), 'scope');
  const wsScope = normalizeValidatedScope(wsOpt?.scope, 'workspace.scope');
  if (topScope && wsScope && JSON.stringify(topScope) !== JSON.stringify(wsScope)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'scope 与 workspace.scope 不一致。', { reason: 'conflicting_scope' });
  }
  const scope = wsScope ?? topScope;
  const entryPaths = normalizeValidatedEntryPaths(readConfigOrTop<readonly string[]>(configObj, inputObj, 'entryPaths'));
  const imagePaths = normalizeValidatedImagePaths(readConfigOrTop<readonly string[]>(configObj, inputObj, 'imagePaths'));

  const { sourceRunId, sourceMode } = normalizeValidatedSourceSelection(
    readConfigOrTop<string>(configObj, inputObj, 'sourceRunId'),
    readConfigOrTop<'default' | 'changes'>(configObj, inputObj, 'sourceMode'),
  );
  const sources = normalizeValidatedSources(
    readConfigOrTop<unknown>(configObj, inputObj, 'sources'),
    { sourceRunId, sourceMode },
  );

  const topEphemeral = resolveEphemeralTriState({ ephemeral: rawInput.ephemeral, ephemeralTriState: rawInput.ephemeralTriState });
  if (topEphemeral === 'ephemeral' && typeof rawInput.threadId === 'string' && rawInput.threadId.trim()) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ephemeral=true 与 threadId 互斥。', { reason: 'ephemeral_thread_conflict' });
  }

  const compiledMembers = compileCaseMembers({ template, rawMembers: rawInput.members, peerMode, independentReview, strict });
  if (strict && retention === 'standby') {
    const sole = compiledMembers.members[0];
    const topPurpose =
      typeof rawInput.purpose === 'string' && rawInput.purpose.trim().length > 0
        ? rawInput.purpose.trim()
        : undefined;
    validateStandbyEligibility({
      retention,
      template,
      memberCount: compiledMembers.members.length,
      purpose: topPurpose === 'implement' ? 'implement' : (sole?.purpose ?? topPurpose),
      access: sole?.access,
      workspaceMode,
      adapter: sole?.adapter,
      ephemeral:
        topEphemeral === 'ephemeral' || sole?.ephemeralTriState === 'ephemeral',
    });
  }
  const codexDefaultEphemeral = readConfigOrTop<boolean>(configObj, inputObj, 'codexDefaultEphemeral') === true;
  const legacyPauseAfterRework = template === 'review_loop' && protocolVersion < 1;

  const intentStr = canonicalIntent({
    action: 'start',
    protocolVersion,
    template,
    ...(retention !== 'close' ? { retention } : {}),
    brief,
    maxRuns,
    maxReworks,
    startMode,
    independentReview,
    peerMode,
    ...(salonEnd !== undefined ? { salonEnd } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    codexDefaultEphemeral,
    workspaceMode,
    ...(workspaceId ? { workspaceId } : {}),
    ...(scope ? { scope } : {}),
    ...(entryPaths ? { entryPaths } : {}),
    ...(imagePaths ? { imagePaths } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceMode ? { sourceMode } : {}),
    ...(sources ? { sources: serializeSourcesForCanonicalIntent(sources) } : {}),
    ...(typeof rawInput.threadId === 'string' && rawInput.threadId.trim() ? { threadId: rawInput.threadId.trim() } : {}),
    ephemeralTriState: topEphemeral,
    members: compiledMembers.members.map((m) => ({
      id: m.id, role: m.role, workerId: m.workerId, adapter: m.adapter, purpose: m.purpose, access: m.access,
      inlinePeer: m.inlinePeer, canAsk: m.canAsk, canHandover: m.canHandover, ephemeralTriState: m.ephemeralTriState,
      ...(m.model ? { model: m.model } : {}),
      ...(m.thoughtLevel ? { thoughtLevel: m.thoughtLevel } : {}),
      ...(m.mode ? { mode: m.mode } : {}),
      ...(m.threadId ? { threadId: m.threadId } : {}),
      ...(m.resumeSessionId ? { resumeSessionId: m.resumeSessionId } : {}),
      ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
      ...(m.memoryKey ? { memoryKey: m.memoryKey } : {}),
      ...(m.memoryScope !== undefined ? { memoryScope: m.memoryScope } : {}),
      ...(m.hermesHome ? { hermesHome: m.hermesHome } : {}),
    })),
  });

  const topThreadId = typeof rawInput.threadId === 'string' && rawInput.threadId.trim().length > 0
    ? rawInput.threadId.trim()
    : undefined;

  return {
    protocolVersion,
    template,
    brief,
    title,
    ...compiledMembers,
    retention,
    maxRuns,
    maxReworks,
    startMode,
    independentReview,
    peerMode,
    ...(salonEnd !== undefined ? { salonEnd } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    codexDefaultEphemeral,
    ephemeralTriState: topEphemeral,
    ...(topThreadId ? { threadId: topThreadId } : {}),
    workspaceMode,
    ...(workspaceId ? { workspaceId } : {}),
    ...(scope ? { scope } : {}),
    ...(entryPaths ? { entryPaths } : {}),
    ...(imagePaths ? { imagePaths } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceMode ? { sourceMode } : {}),
    ...(sources ? { sources } : {}),
    legacyPauseAfterRework,
    canonicalIntent: intentStr,
  };
}

export { PROTOCOL_VERSION as CURRENT_PROTOCOL_VERSION };
