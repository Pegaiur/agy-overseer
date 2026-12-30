// packages/drivers/src/acp-policy.ts — ACP 策略观测与唯一权威 configDiagnostics 构造（零环叶模块）

import {
  clipAllowedValuesForDisplay,
  type ConfigDiagnosticEntry,
  type ConfigDiagnosticsSnapshot,
  type ConfigModeDecision,
  type ConfigVerificationStatus,
  type DeliveredContextMetadata,
} from '@ovsr/protocol';
import {
  flattenConfigOptionValues,
  getAcpConfigSnapshot,
  type AcpConfigOption,
  type AcpSessionState,
} from './acp-session.ts';

const MODEL_ALIASES = ['model'] as const;
const EFFORT_ALIASES = [
  'reasoning_effort',
  'thought_level',
  'thoughtlevel',
  'thinking_level',
  'effort',
] as const;
const MODE_ALIASES = ['edit_approval_policy', 'mode', 'approval_mode'] as const;

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function findAcpPolicyOption(
  options: readonly AcpConfigOption[],
  aliases: readonly string[],
): AcpConfigOption | undefined {
  for (const alias of aliases) {
    const exactId = options.find((opt) => opt.id.toLowerCase() === alias);
    if (exactId) return exactId;
  }
  for (const alias of aliases) {
    const byCat = options.find((opt) => opt.category?.toLowerCase() === alias);
    if (byCat) return byCat;
  }
  return undefined;
}

/** 提取指定策略项的未截断完整可选值列表（供内存策略匹配，严禁用于直接落盘展示）。 */
export function extractFullAcpAllowedValues(
  options: readonly AcpConfigOption[],
  key: 'model' | 'effort' | 'mode',
): readonly string[] {
  const aliases =
    key === 'model' ? MODEL_ALIASES : key === 'effort' ? EFFORT_ALIASES : MODE_ALIASES;
  const opt = findAcpPolicyOption(options, aliases);
  if (!opt) return [];
  return flattenConfigOptionValues(opt.options);
}

export interface BuildConfigDiagnosticEntryInput {
  readonly requested: string | null;
  readonly observed: string | null;
  readonly fullAllowedValues?: readonly string[];
  /** 若存在唯一后缀解析后的目标值（如 Hermes model 后缀匹配），以之作为核验比对目标，但保留原始 requested。 */
  readonly effectiveRequested?: string | null;
  readonly forceUnsupported?: boolean;
  /** 模式协商期结构化决策（仅挂于 mode 条目）。 */
  readonly decision?: ConfigModeDecision;
  /** 协商落定后运行期是否改离基线（仅挂于 mode 条目）。 */
  readonly runtimeDrifted?: boolean;
}

/**
 * 构造单项配置诊断条目：
 * - 内存核验严格使用未截断完整 fullAllowedValues；
 * - 展示/落盘字段 allowedValues 经 clipAllowedValuesForDisplay 裁剪至 <= 32 项、每项 <= 64 字符。
 */
export function buildConfigDiagnosticEntry(
  input: BuildConfigDiagnosticEntryInput,
): ConfigDiagnosticEntry {
  const requested = nonEmpty(input.requested);
  const observed = nonEmpty(input.observed);
  const compareTarget = nonEmpty(input.effectiveRequested) ?? requested;
  const fullAllowed = input.fullAllowedValues ?? [];

  let status: ConfigVerificationStatus;
  if (input.forceUnsupported === true) {
    status = 'unsupported';
  } else if (
    compareTarget !== null &&
    fullAllowed.length > 0 &&
    !fullAllowed.includes(compareTarget)
  ) {
    status = 'unsupported';
  } else if (compareTarget !== null && observed !== null) {
    status = observed === compareTarget ? 'confirmed' : 'mismatch';
  } else if (compareTarget === null && observed !== null) {
    status = 'confirmed';
  } else {
    status = 'unverified';
  }

  const clipped = clipAllowedValuesForDisplay(fullAllowed);
  return {
    requested,
    observed,
    status,
    ...(clipped.values.length > 0 ? { allowedValues: clipped.values } : {}),
    ...(clipped.truncated
      ? { allowedValuesTruncated: true, allowedValuesTotal: clipped.total }
      : {}),
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.runtimeDrifted !== undefined ? { runtimeDrifted: input.runtimeDrifted } : {}),
  };
}

export interface BuildAcpConfigDiagnosticsInput {
  readonly sessionState: AcpSessionState;
  readonly requested?: {
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly mode?: string | null;
  };
  readonly observed?: {
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly mode?: string | null;
  };
  readonly resolvedModel?: string | null;
  readonly modelUnsupported?: boolean;
  readonly modeUnsupported?: boolean;
}

/**
 * 构造唯一权威 ACP 配置诊断快照（专供写入 binding_json.configDiagnostics，绝不与 result_json 双写）：
 * 每次产出完整快照，严格遵守 mergePatchObject 顶层整键覆盖纪律。
 */
export function buildAcpConfigDiagnosticsSnapshot(
  input: BuildAcpConfigDiagnosticsInput,
): ConfigDiagnosticsSnapshot | undefined {
  const { sessionState } = input;
  const reqModel =
    input.requested !== undefined
      ? nonEmpty(input.requested.model)
      : nonEmpty(sessionState.configRequested['model']);
  const reqEffort =
    input.requested !== undefined
      ? nonEmpty(input.requested.effort)
      : nonEmpty(sessionState.configRequested['effort']) ??
        nonEmpty(sessionState.configRequested['thought_level']);
  const reqMode =
    input.requested !== undefined
      ? nonEmpty(input.requested.mode)
      : nonEmpty(sessionState.configRequested['mode']);

  const obsModel =
    input.observed !== undefined
      ? nonEmpty(input.observed.model)
      : nonEmpty(sessionState.configObserved['model']);
  const obsEffort =
    input.observed !== undefined
      ? nonEmpty(input.observed.effort)
      : nonEmpty(sessionState.configObserved['effort']) ??
        nonEmpty(sessionState.configObserved['thought_level']);
  const obsMode =
    input.observed !== undefined
      ? nonEmpty(input.observed.mode)
      : nonEmpty(sessionState.configObserved['mode']);

  const modelOpt = findAcpPolicyOption(sessionState.configOptions, MODEL_ALIASES);
  const effortOpt = findAcpPolicyOption(sessionState.configOptions, EFFORT_ALIASES);
  const modeOpt = findAcpPolicyOption(sessionState.configOptions, MODE_ALIASES);

  const modelAllowed = modelOpt ? flattenConfigOptionValues(modelOpt.options) : [];
  const effortAllowed = effortOpt ? flattenConfigOptionValues(effortOpt.options) : [];
  const modeAllowed = modeOpt ? flattenConfigOptionValues(modeOpt.options) : [];

  const modeDecision = sessionState.modeDecision;
  const modeRuntimeDrifted =
    sessionState.modeNegotiationSettled || sessionState.modeRuntimeDrifted
      ? sessionState.modeRuntimeDrifted
      : undefined;

  const hasModel = reqModel !== null || obsModel !== null || modelOpt !== undefined;
  const hasEffort = reqEffort !== null || obsEffort !== null || effortOpt !== undefined;
  const hasMode =
    reqMode !== null ||
    obsMode !== null ||
    modeOpt !== undefined ||
    modeDecision !== undefined ||
    modeRuntimeDrifted === true;

  if (!hasModel && !hasEffort && !hasMode) {
    return undefined;
  }

  const inferredModelUnsupported =
    input.modelUnsupported === true ||
    sessionState.configWarnings.includes('model_ambiguous') ||
    (obsModel === null &&
      sessionState.configWarnings.some((w) => w.startsWith('config_set_failed:model:')));
  const inferredModeUnsupported =
    input.modeUnsupported === true ||
    (obsMode === null &&
      sessionState.configWarnings.some((w) => w.startsWith('config_set_failed:mode:')));

  return {
    ...(hasModel
      ? {
          model: buildConfigDiagnosticEntry({
            requested: reqModel,
            observed: obsModel,
            fullAllowedValues: modelAllowed,
            effectiveRequested: input.resolvedModel,
            forceUnsupported: inferredModelUnsupported,
          }),
        }
      : {}),
    ...(hasEffort
      ? {
          effort: buildConfigDiagnosticEntry({
            requested: reqEffort,
            observed: obsEffort,
            fullAllowedValues: effortAllowed,
          }),
        }
      : {}),
    ...(hasMode
      ? {
          mode: buildConfigDiagnosticEntry({
            requested: reqMode,
            observed: obsMode,
            fullAllowedValues: modeAllowed,
            forceUnsupported: inferredModeUnsupported,
            decision: modeDecision,
            runtimeDrifted: modeRuntimeDrifted,
          }),
        }
      : {}),
  };
}

/** 从待投递候选构造实际投递后才允许落账的 binding 补丁（空则返回 null）。 */
export function buildDeliveredMetaBindingPatch(
  meta: DeliveredContextMetadata | undefined,
): Record<string, unknown> | null {
  if (!meta) return null;
  const patch: Record<string, unknown> = {};
  if (Array.isArray(meta.deliveredReplyPostIds) && meta.deliveredReplyPostIds.length > 0) {
    patch['deliveredReplyPostIds'] = [...meta.deliveredReplyPostIds];
  }
  if (Array.isArray(meta.deliveredDirectivePostIds) && meta.deliveredDirectivePostIds.length > 0) {
    patch['deliveredDirectivePostIds'] = [...meta.deliveredDirectivePostIds];
  }
  if (Array.isArray(meta.deliveredSourceKeys) && meta.deliveredSourceKeys.length > 0) {
    patch['deliveredSourceKeys'] = [...meta.deliveredSourceKeys];
  }
  if (typeof meta.deliveredSourceRunId === 'string' && meta.deliveredSourceRunId.length > 0) {
    patch['deliveredSourceRunId'] = meta.deliveredSourceRunId;
  }
  if (meta.deliveredSourceMode === 'default' || meta.deliveredSourceMode === 'changes') {
    patch['deliveredSourceMode'] = meta.deliveredSourceMode;
  }
  if (Array.isArray(meta.deliveredEntryPaths)) {
    patch['deliveredEntryPaths'] = [...meta.deliveredEntryPaths];
  }
  if (typeof meta.deliveredPeerGuide === 'boolean') {
    patch['deliveredPeerGuide'] = meta.deliveredPeerGuide;
  }
  if (Array.isArray(meta.deliveredImagePaths) && meta.deliveredImagePaths.length > 0) {
    patch['deliveredImagePaths'] = [...meta.deliveredImagePaths];
  }
  if (Array.isArray(meta.deliveredImageKeys) && meta.deliveredImageKeys.length > 0) {
    patch['deliveredImageKeys'] = [...meta.deliveredImageKeys];
  }
  if (
    Array.isArray(meta.deliveredOmittedImagePaths) &&
    meta.deliveredOmittedImagePaths.length > 0
  ) {
    patch['deliveredOmittedImagePaths'] = [...meta.deliveredOmittedImagePaths];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** 构造 ACP 会话绑定补丁（写入唯一权威 configDiagnostics，仅在 includeDeliveredMeta=true 时写入投递后元数据）。 */
export function buildAcpSessionBinding(params: {
  readonly baseBinding?: Readonly<Record<string, unknown>>;
  readonly sessionState: AcpSessionState;
  readonly sessionKey?: string;
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly includeDeliveredMeta: boolean;
  readonly configDiagnosticsOverride?: ConfigDiagnosticsSnapshot;
}): Record<string, unknown> {
  const binding: Record<string, unknown> = { ...(params.baseBinding ?? {}) };
  if (params.sessionState.sessionId) {
    binding['sessionId'] = params.sessionState.sessionId;
    binding['acpSessionId'] = params.sessionState.sessionId;
    binding['sessionResumed'] = params.sessionState.sessionResumed;
    if (typeof params.sessionKey === 'string' && params.sessionKey.length > 0) {
      binding['sessionKey'] = params.sessionKey;
    }
  }
  const cfg = getAcpConfigSnapshot(params.sessionState);
  if (Object.keys(cfg.requested).length > 0 || Object.keys(cfg.observed).length > 0) {
    binding['config'] = cfg;
  }
  const diagnostics =
    params.configDiagnosticsOverride ??
    buildAcpConfigDiagnosticsSnapshot({ sessionState: params.sessionState });
  if (diagnostics) {
    binding['configDiagnostics'] = diagnostics;
  }
  if (params.includeDeliveredMeta) {
    const metaPatch = buildDeliveredMetaBindingPatch(params.pendingDeliveryMeta);
    if (metaPatch) Object.assign(binding, metaPatch);
  }
  return binding;
}
