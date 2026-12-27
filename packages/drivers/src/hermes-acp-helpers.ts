// packages/drivers/src/hermes-acp-helpers.ts — Hermes ACP 模型唯一后缀匹配、只读 edit_approval_policy 降级守卫与 Gateway 证据检测

import {
  isHermesGatewayState,
  type AcpConfigSnapshot,
  type ConfigDiagnosticsSnapshot,
  type HermesGatewayState,
} from '@ovsr/protocol';
import type { AcpTransport } from './acp-transport.ts';
import { buildAcpConfigDiagnosticsSnapshot } from './acp-policy.ts';
import {
  AcpSessionError,
  applyObservedConfigUpdate,
  flattenConfigOptionValues,
  type AcpConfigOption,
  type AcpSessionState,
} from './acp-session.ts';

export const DEFAULT_HERMES_RPC_TIMEOUT_MS = 45_000;
export const HERMES_ACP_ARGS: readonly string[] = Object.freeze(['acp']);

const HERMES_MODEL_ALIASES = ['model'];
const HERMES_EFFORT_ALIASES = ['reasoning_effort', 'thought_level', 'effort'];
const HERMES_MODE_ALIASES = ['edit_approval_policy', 'mode'];
const HERMES_EDIT_APPROVAL_ALIASES = ['edit_approval_policy'];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function findOptionByAliases(
  options: readonly AcpConfigOption[],
  aliases: readonly string[],
): AcpConfigOption | undefined {
  for (const alias of aliases) {
    const exactId = options.find((o) => o.id.toLowerCase() === alias);
    if (exactId) return exactId;
  }
  for (const alias of aliases) {
    const byCat = options.find((o) => o.category?.toLowerCase() === alias);
    if (byCat) return byCat;
  }
  return undefined;
}

export interface HermesModelMatchResult {
  readonly matched: string | null;
  readonly ambiguous: boolean;
  readonly candidates?: readonly string[];
  readonly reason?: 'model_ambiguous' | 'model_not_found';
}

/**
 * Hermes 模型选项匹配规则：
 * 1. 先精确匹配；
 * 2. choices 为空时原样透传；
 * 3. 请求无冒号时，允许按第一个冒号后的完整后缀唯一匹配；多命中返回 model_ambiguous 且禁止设置；
 * 4. 含显式 provider（含冒号）但未精确命中时，严禁跨源匹配。
 */
export function matchHermesModelOption(
  requestedModel: string,
  choices: readonly string[],
): HermesModelMatchResult {
  const clean = requestedModel.trim();
  if (choices.length === 0) {
    return { matched: clean, ambiguous: false };
  }
  if (choices.includes(clean)) {
    return { matched: clean, ambiguous: false };
  }
  if (clean.includes(':')) {
    return { matched: null, ambiguous: false, reason: 'model_not_found' };
  }

  const suffixMatches = choices.filter((choice) => {
    const colonIdx = choice.indexOf(':');
    if (colonIdx === -1) return false;
    return choice.slice(colonIdx + 1) === clean;
  });

  if (suffixMatches.length === 1) {
    return { matched: suffixMatches[0]!, ambiguous: false };
  }
  if (suffixMatches.length > 1) {
    return {
      matched: null,
      ambiguous: true,
      candidates: suffixMatches,
      reason: 'model_ambiguous',
    };
  }
  return { matched: null, ambiguous: false, reason: 'model_not_found' };
}

/**
 * 任务读写判定：仅看真实 input.access / purpose。
 * 显式 read 优先；未指定 write 的 research / review / consult 为只读；其余为写任务。
 */
export function isHermesReadonlyTask(input: {
  readonly access?: string | null;
  readonly purpose?: string | null;
}): boolean {
  if (input.access === 'read') return true;
  if (input.access === 'write') return false;
  const purpose = nonEmpty(input.purpose)?.toLowerCase();
  return purpose === 'research' || purpose === 'review' || purpose === 'consult';
}

export type HermesGatewayEvidenceSource = 'capabilities' | 'session' | 'update' | 'config';

const HERMES_GATEWAY_STATE_RANK: Readonly<Record<HermesGatewayState, number>> = {
  capabilityDeclared: 1,
  activityUnknown: 2,
  confirmedActive: 3,
};

/** 合并 Hermes 三态 Gateway 证据（强证据不可被弱证据降级：confirmedActive > activityUnknown > capabilityDeclared > null）。 */
export function mergeHermesGatewayState(
  current: HermesGatewayState | null,
  next: HermesGatewayState | null,
): HermesGatewayState | null {
  if (!next) return current;
  if (!current) return next;
  return HERMES_GATEWAY_STATE_RANK[next] > HERMES_GATEWAY_STATE_RANK[current] ? next : current;
}

function classifyGatewayFieldValue(
  val: unknown,
  fieldKind: 'background' | 'gateway',
  source: HermesGatewayEvidenceSource,
): HermesGatewayState | null {
  if (val === false || val === null || val === undefined) return null;
  if (val === true) {
    if (fieldKind === 'background') {
      return source === 'capabilities' ? 'capabilityDeclared' : 'confirmedActive';
    }
    return source === 'config' ? 'confirmedActive' : 'capabilityDeclared';
  }
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (
      lower.length === 0 ||
      lower === 'false' ||
      lower === 'none' ||
      lower === 'inactive' ||
      lower === 'idle' ||
      lower === 'disabled' ||
      lower === 'off' ||
      lower === 'stopped'
    ) {
      return null;
    }
    if (
      lower === 'active' ||
      lower === 'running' ||
      lower === 'busy' ||
      lower === 'confirmedactive' ||
      lower === 'confirmed_active'
    ) {
      return 'confirmedActive';
    }
    if (
      lower === 'unknown' ||
      lower === 'activityunknown' ||
      lower === 'activity_unknown' ||
      lower === 'unverified' ||
      lower === 'indeterminate'
    ) {
      return 'activityUnknown';
    }
    if (
      lower === 'declared' ||
      lower === 'supported' ||
      lower === 'available' ||
      lower === 'enabled' ||
      lower === 'capabilitydeclared' ||
      lower === 'capability_declared'
    ) {
      return 'capabilityDeclared';
    }
    if (source === 'capabilities') return 'capabilityDeclared';
    return 'activityUnknown';
  }
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    if (obj['enabled'] === false || obj['active'] === false || obj['running'] === false) {
      return null;
    }
    if (isHermesGatewayState(obj['gatewayState'])) {
      return obj['gatewayState'];
    }
    const statusStr = nonEmpty(obj['status'])?.toLowerCase() ?? nonEmpty(obj['state'])?.toLowerCase();
    const activityStr = nonEmpty(obj['activity'])?.toLowerCase();
    if (
      statusStr === 'none' ||
      statusStr === 'false' ||
      statusStr === 'idle' ||
      statusStr === 'inactive' ||
      statusStr === 'disabled' ||
      statusStr === 'off' ||
      statusStr === 'stopped' ||
      activityStr === 'none' ||
      activityStr === 'false' ||
      activityStr === 'idle' ||
      activityStr === 'inactive' ||
      activityStr === 'stopped'
    ) {
      return null;
    }
    if (
      obj['active'] === true ||
      obj['running'] === true ||
      obj['backgroundActive'] === true ||
      statusStr === 'active' ||
      statusStr === 'running' ||
      statusStr === 'busy' ||
      activityStr === 'active' ||
      activityStr === 'running'
    ) {
      return 'confirmedActive';
    }
    if (
      obj['active'] === 'unknown' ||
      statusStr === 'unknown' ||
      statusStr === 'unverified' ||
      activityStr === 'unknown'
    ) {
      return 'activityUnknown';
    }
    if (
      obj['supported'] === true ||
      obj['available'] === true ||
      statusStr === 'declared' ||
      statusStr === 'supported' ||
      statusStr === 'available' ||
      statusStr === 'enabled'
    ) {
      return 'capabilityDeclared';
    }
    if (Object.keys(obj).length === 0) return null;
    return source === 'capabilities' ? 'capabilityDeclared' : 'activityUnknown';
  }
  return null;
}

/**
 * 分类 initialize 能力、session 响应或 session/update 中的 Hermes Gateway 三态证据：
 * - `capabilityDeclared`：仅能力宣告（如 agentCapabilities.gateway: true），不触发留锁；
 * - `confirmedActive`：明确后台/外部网关活动证据（如 backgroundActive: true），触发留锁/阻断；
 * - `activityUnknown`：存在网关但活跃状态不明，记录供观测、不触发无据留锁。
 */
export function classifyHermesGatewayEvidence(
  payload: unknown,
  source: HermesGatewayEvidenceSource = 'session',
): HermesGatewayState | null {
  const rec = asRecord(payload);
  if (!rec) return null;

  let state: HermesGatewayState | null = null;
  if (isHermesGatewayState(rec['gatewayState'])) {
    state = mergeHermesGatewayState(state, rec['gatewayState']);
  }

  for (const bgKey of ['backgroundActive', 'background'] as const) {
    if (Object.prototype.hasOwnProperty.call(rec, bgKey)) {
      state = mergeHermesGatewayState(
        state,
        classifyGatewayFieldValue(rec[bgKey], 'background', source),
      );
    }
  }
  for (const gwKey of ['externalGateway', 'gateway'] as const) {
    if (Object.prototype.hasOwnProperty.call(rec, gwKey)) {
      state = mergeHermesGatewayState(
        state,
        classifyGatewayFieldValue(rec[gwKey], 'gateway', source),
      );
    }
  }

  for (const capKey of ['agentCapabilities', 'capabilities'] as const) {
    const nested = asRecord(rec[capKey]);
    if (nested) {
      state = mergeHermesGatewayState(
        state,
        classifyHermesGatewayEvidence(nested, 'capabilities'),
      );
    }
  }
  for (const nestedKey of ['session', 'meta', '_meta'] as const) {
    const nested = asRecord(rec[nestedKey]);
    if (nested) {
      state = mergeHermesGatewayState(state, classifyHermesGatewayEvidence(nested, source));
    }
  }
  return state;
}

/** 兼容入口：仅当存在已确认活跃后台/网关证据（confirmedActive）时返回 true。 */
export function detectHermesGatewayEvidence(payload: unknown): boolean {
  return classifyHermesGatewayEvidence(payload) === 'confirmedActive';
}

export interface HermesConfigNegotiationInput {
  readonly model?: string;
  readonly effort?: string;
  readonly mode?: string;
  readonly readonlyTask: boolean;
  readonly timeoutMs: number;
}

export interface HermesConfigNegotiationResult {
  readonly requested: Readonly<{
    readonly model: string | null;
    readonly effort: string | null;
    readonly mode: string | null;
  }>;
  readonly observed: Readonly<{
    readonly model: string | null;
    readonly effort: string | null;
    readonly mode: string | null;
  }>;
  readonly resolvedModel: string | null;
  readonly modelUnsupported: boolean;
  readonly warnings: readonly string[];
  readonly snapshot: AcpConfigSnapshot;
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
}

function readOwnOptionValue(opt: AcpConfigOption | undefined): string | null {
  if (!opt) return null;
  return nonEmpty(opt.currentValue) ?? nonEmpty(opt.value) ?? null;
}

function updateObservedFromSetResult(
  state: AcpSessionState,
  optionId: string,
  res: unknown,
): string | null {
  const rec = asRecord(res);
  if (!rec) return null;
  if (Array.isArray(rec['configOptions'])) {
    // 复用公共按 id 合并逻辑，仅从本次服务端原始回包读取目标选项自身值以防局部省略误取旧值充当确认
    applyObservedConfigUpdate(state, rec);
    let returnedTarget: Record<string, unknown> | null = null;
    for (const item of rec['configOptions']) {
      const itemRec = asRecord(item);
      if (nonEmpty(itemRec?.['id']) === optionId) {
        returnedTarget = itemRec;
      }
    }
    return returnedTarget
      ? (nonEmpty(returnedTarget['currentValue']) ?? nonEmpty(returnedTarget['value']))
      : null;
  }
  const returnedId = nonEmpty(rec['configId']) ?? nonEmpty(rec['id']);
  if (returnedId && returnedId !== optionId) {
    applyObservedConfigUpdate(state, rec);
    return null;
  }
  const val = nonEmpty(rec['value']) ?? nonEmpty(rec['currentValue']);
  if (val || Array.isArray(rec['options'])) {
    applyObservedConfigUpdate(state, { ...rec, configId: optionId });
  }
  return val;
}

/**
 * Hermes 配置协商（严格遵循契约 §四）：
 * - model：精确匹配 -> 空 choices 透传 -> 无冒号唯一后缀匹配（多命中记 model_ambiguous 不设）；
 * - effort：识别 reasoning_effort / thought_level / effort；
 * - mode：识别 edit_approval_policy / mode；写任务默认 workspace_session，只读默认 requested.mode: null；
 * - 只读任务在 model/effort 协商后重读最新 edit_approval_policy 自身真实值（严禁混用 mode 别名或缓存旧值），
 *   当前非 ask 时必须降级并确认 ask；缺 ask / RPC 失败 / 未确认一律抛 AcpSessionError('readonly_policy_downgrade_failed') 拒发 prompt；
 * - requested 保留原请求，observed 初值全 null 仅取真实回显，双方非空不符记 config_drift。
 */
export async function negotiateHermesSessionConfig(
  transport: AcpTransport,
  state: AcpSessionState,
  input: HermesConfigNegotiationInput,
): Promise<HermesConfigNegotiationResult> {
  const warnings: string[] = [];
  const reqModel = nonEmpty(input.model);
  const reqEffort = nonEmpty(input.effort);
  const explicitMode = nonEmpty(input.mode);
  // 只读任务严禁通过显式非 'ask' mode 绕过 edit_approval_policy='ask' 降级守卫
  if (input.readonlyTask && explicitMode !== null && explicitMode !== 'ask') {
    throw new AcpSessionError(
      'readonly_policy_downgrade_failed',
      `只读任务禁止显式放宽 mode=${explicitMode} 绕过 edit_approval_policy=ask 守卫，拒绝投递 prompt。`,
    );
  }
  const reqMode = input.readonlyTask ? explicitMode : (explicitMode ?? 'workspace_session');

  const modelOpt = findOptionByAliases(state.configOptions, HERMES_MODEL_ALIASES);
  const initialEffortOpt = findOptionByAliases(state.configOptions, HERMES_EFFORT_ALIASES);
  const initialEditApprovalOpt = findOptionByAliases(state.configOptions, HERMES_EDIT_APPROVAL_ALIASES);
  const initialModeOpt =
    initialEditApprovalOpt ?? findOptionByAliases(state.configOptions, HERMES_MODE_ALIASES);

  let observedModel: string | null = readOwnOptionValue(modelOpt);
  let observedEffort: string | null = readOwnOptionValue(initialEffortOpt);
  let observedMode: string | null = readOwnOptionValue(initialModeOpt);

  const syncObservedFromLatestOptions = (): void => {
    const mOpt = findOptionByAliases(state.configOptions, HERMES_MODEL_ALIASES);
    const eOpt = findOptionByAliases(state.configOptions, HERMES_EFFORT_ALIASES);
    const eaOpt = findOptionByAliases(state.configOptions, HERMES_EDIT_APPROVAL_ALIASES);
    const mdOpt = eaOpt ?? findOptionByAliases(state.configOptions, HERMES_MODE_ALIASES);
    if (mOpt) {
      const v = readOwnOptionValue(mOpt);
      if (v !== null) observedModel = v;
    }
    if (eOpt) {
      const v = readOwnOptionValue(eOpt);
      if (v !== null) observedEffort = v;
    }
    if (mdOpt) {
      const v = readOwnOptionValue(mdOpt);
      if (v !== null) observedMode = v;
    }
  };

  let resolvedModelForDriftCheck: string | null = reqModel;
  let modelUnsupported = false;

  // 1. Model 协商
  if (reqModel && state.sessionId) {
    if (!modelOpt) {
      warnings.push('config_option_missing:model');
    } else {
      const choices = flattenConfigOptionValues(modelOpt.options);
      const match = matchHermesModelOption(reqModel, choices);
      if (match.ambiguous) {
        modelUnsupported = true;
        warnings.push('model_ambiguous');
      } else if (!match.matched) {
        modelUnsupported = true;
        warnings.push(`config_value_unsupported:model=${reqModel}`);
      } else {
        try {
          let applied = false;
          const applyModelSet = (raw: unknown): void => {
            if (applied) return;
            applied = true;
            updateObservedFromSetResult(state, modelOpt.id, raw);
          };
          const res = await transport.request<unknown>(
            'session/set_config_option',
            {
              sessionId: state.sessionId,
              configId: modelOpt.id,
              value: match.matched,
            },
            { timeoutMs: input.timeoutMs, onResponse: applyModelSet },
          );
          resolvedModelForDriftCheck = match.matched;
          applyModelSet(res);
          syncObservedFromLatestOptions();
        } catch (err) {
          warnings.push(`config_set_failed:model:${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 2. Effort 协商（重读最新 configOptions，防止模型切换变更选项）
  const effortOpt = findOptionByAliases(state.configOptions, HERMES_EFFORT_ALIASES);
  if (reqEffort && state.sessionId) {
    if (!effortOpt) {
      warnings.push('config_option_missing:effort');
    } else {
      const choices = flattenConfigOptionValues(effortOpt.options);
      if (choices.length > 0 && !choices.includes(reqEffort)) {
        warnings.push(`config_value_unsupported:effort=${reqEffort}`);
      } else {
        try {
          let applied = false;
          const applyEffortSet = (raw: unknown): void => {
            if (applied) return;
            applied = true;
            updateObservedFromSetResult(state, effortOpt.id, raw);
          };
          const res = await transport.request<unknown>(
            'session/set_config_option',
            {
              sessionId: state.sessionId,
              configId: effortOpt.id,
              value: reqEffort,
            },
            { timeoutMs: input.timeoutMs, onResponse: applyEffortSet },
          );
          applyEffortSet(res);
          syncObservedFromLatestOptions();
        } catch (err) {
          warnings.push(`config_set_failed:effort:${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 3. Mode / 只读 edit_approval_policy 降级守卫（始终以 model/effort 协商后的最新 edit_approval_policy 自身值为准）
  const editApprovalOpt = findOptionByAliases(state.configOptions, HERMES_EDIT_APPROVAL_ALIASES);
  const modeOpt = editApprovalOpt ?? findOptionByAliases(state.configOptions, HERMES_MODE_ALIASES);
  if (input.readonlyTask) {
    if (!editApprovalOpt) {
      // 诚实披露未观测到只读策略选项：不强停、不伪造 observed.mode
      if (!warnings.includes('readonly_policy_unverified')) {
        warnings.push('readonly_policy_unverified');
      }
    } else if (state.sessionId) {
      const currentPolicy = readOwnOptionValue(editApprovalOpt);
      observedMode = currentPolicy;
      if (currentPolicy !== 'ask') {
        const choices = flattenConfigOptionValues(editApprovalOpt.options);
        if (choices.length > 0 && !choices.includes('ask')) {
          throw new AcpSessionError(
            'readonly_policy_downgrade_failed',
            `只读任务检测到 edit_approval_policy=${currentPolicy ?? 'unknown'}，且服务端缺少 ask 选项，拒绝投递 prompt。`,
          );
        }
        let setRes: unknown;
        let confirmed: string | null = null;
        let appliedPolicySet = false;
        const applyPolicySet = (raw: unknown): void => {
          if (appliedPolicySet) return;
          appliedPolicySet = true;
          confirmed = updateObservedFromSetResult(state, editApprovalOpt.id, raw);
        };
        try {
          setRes = await transport.request<unknown>(
            'session/set_config_option',
            {
              sessionId: state.sessionId,
              configId: editApprovalOpt.id,
              value: 'ask',
            },
            { timeoutMs: input.timeoutMs, onResponse: applyPolicySet },
          );
        } catch (err) {
          throw new AcpSessionError(
            'readonly_policy_downgrade_failed',
            `只读任务降级 edit_approval_policy=ask 失败：${err instanceof Error ? err.message : String(err)}`,
            err,
          );
        }
        applyPolicySet(setRes);
        // 严禁经 syncObservedFromLatestOptions 回退读取 mode 别名，仅核验 edit_approval_policy 自身最新值
        // 若同 chunk 随后推送了策略变更，latestOwn 会反映最新值并拦截过时的 ask 回包确认
        const latestEditOpt = findOptionByAliases(state.configOptions, HERMES_EDIT_APPROVAL_ALIASES);
        const latestOwn = readOwnOptionValue(latestEditOpt);
        const confirmedOwn = confirmed === 'ask' ? latestOwn : (confirmed ?? latestOwn);
        if (confirmedOwn !== 'ask') {
          throw new AcpSessionError(
            'readonly_policy_downgrade_failed',
            `只读任务降级 edit_approval_policy=ask 后未获确认（observed=${confirmedOwn ?? 'null'}），拒绝投递 prompt。`,
          );
        }
        observedMode = confirmedOwn;
      }
    }
  } else if (reqMode && state.sessionId) {
    if (!modeOpt) {
      warnings.push('config_option_missing:mode');
    } else {
      const choices = flattenConfigOptionValues(modeOpt.options);
      if (choices.length > 0 && !choices.includes(reqMode)) {
        warnings.push(`config_value_unsupported:mode=${reqMode}`);
      } else {
        try {
          let applied = false;
          const applyModeSet = (raw: unknown): void => {
            if (applied) return;
            applied = true;
            updateObservedFromSetResult(state, modeOpt.id, raw);
          };
          const res = await transport.request<unknown>(
            'session/set_config_option',
            {
              sessionId: state.sessionId,
              configId: modeOpt.id,
              value: reqMode,
            },
            { timeoutMs: input.timeoutMs, onResponse: applyModeSet },
          );
          applyModeSet(res);
          syncObservedFromLatestOptions();
        } catch (err) {
          warnings.push(`config_set_failed:mode:${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 4. config_drift 核验：仅当双方均非空且实际值不符时记录
  const hasModelDrift =
    resolvedModelForDriftCheck !== null &&
    observedModel !== null &&
    resolvedModelForDriftCheck !== observedModel;
  const hasEffortDrift =
    reqEffort !== null && observedEffort !== null && reqEffort !== observedEffort;
  const hasModeDrift = reqMode !== null && observedMode !== null && reqMode !== observedMode;
  if (hasModelDrift || hasEffortDrift || hasModeDrift) {
    warnings.push('config_drift');
  }

  const requested = Object.freeze({
    model: reqModel,
    effort: reqEffort,
    mode: reqMode,
  });
  const observed = Object.freeze({
    model: observedModel,
    effort: observedEffort,
    mode: observedMode,
  });

  state.configRequested['model'] = requested.model;
  state.configRequested['effort'] = requested.effort;
  state.configRequested['mode'] = requested.mode;
  state.configObserved['model'] = observed.model;
  state.configObserved['effort'] = observed.effort;
  state.configObserved['mode'] = observed.mode;
  for (const w of warnings) {
    if (!state.configWarnings.includes(w)) {
      state.configWarnings.push(w);
    }
  }

  const configDiagnostics = buildAcpConfigDiagnosticsSnapshot({
    sessionState: state,
    requested,
    observed,
    resolvedModel: resolvedModelForDriftCheck,
    modelUnsupported,
  });

  return {
    requested,
    observed,
    resolvedModel: resolvedModelForDriftCheck,
    modelUnsupported,
    warnings,
    snapshot: {
      requested: { ...requested },
      observed: { ...observed },
    },
    ...(configDiagnostics ? { configDiagnostics } : {}),
  };
}

/** 实际投递 session/prompt 前复核只读 edit_approval_policy，防显式 mode 绕过或 onBeforeSend 期间配置漂移。 */
export function assertHermesReadonlyPolicyBeforePrompt(
  state: AcpSessionState,
  input: { readonly readonlyTask: boolean; readonly explicitMode?: string | null },
): void {
  if (!input.readonlyTask) return;
  const explicitMode = nonEmpty(input.explicitMode);
  if (explicitMode !== null && explicitMode !== 'ask') {
    throw new AcpSessionError(
      'readonly_policy_downgrade_failed',
      `投递 prompt 前复核拦截只读任务显式非 ask 模式（mode=${explicitMode}），拒绝投递。`,
    );
  }
  const editApprovalOpt = findOptionByAliases(state.configOptions, HERMES_EDIT_APPROVAL_ALIASES);
  if (!editApprovalOpt) return;
  const current = readOwnOptionValue(editApprovalOpt);
  if (current !== 'ask') {
    throw new AcpSessionError(
      'readonly_policy_downgrade_failed',
      `投递 prompt 前复核发现 edit_approval_policy=${current ?? 'null'} 已偏离只读 ask，拒绝投递。`,
    );
  }
}
