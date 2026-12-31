// packages/drivers/src/acp-session.ts — ACP initialize / session/resume / session/new 与配置选项协商

import {
  OVERSEER_VERSION,
  clipAllowedValuesForDisplay,
  type AcpConfigSnapshot,
  type ConfigModeDecision,
} from '@ovsr/protocol';
import type { AcpTransport } from './acp-transport.ts';

export interface AcpConfigOptionValue {
  readonly value: string;
  readonly label?: string;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly category?: string;
  readonly currentValue?: string;
  readonly value?: string;
  readonly options?: readonly unknown[];
}

export interface AcpSessionState {
  initialized: boolean;
  agentCapabilities: Readonly<Record<string, unknown>>;
  promptCapabilities: Readonly<Record<string, unknown>>;
  sessionId: string | null;
  sessionResumed: boolean;
  configOptionsReceived: boolean;
  configOptions: readonly AcpConfigOption[];
  readonly configRequested: Record<string, string | null | undefined>;
  readonly configObserved: Record<string, string | null | undefined>;
  readonly configWarnings: string[];
  /** 模式协商期结构化决策（独立于最终 observed 诊断）。 */
  modeDecision?: ConfigModeDecision;
  /** 模式协商落定时的基线 observed.mode（用于判定运行期是否改离基线）。 */
  modeBaselineObserved?: string | null;
  /** 是否已完成模式协商并锁存基线。 */
  modeNegotiationSettled: boolean;
  /** 协商落定后运行期 config_option_update 是否将 observed.mode 改离基线（一经置 true 永不复位）。 */
  modeRuntimeDrifted: boolean;
  /** 每次观测到宿主 mode 值时同步触发（覆盖 session/new、session/resume、设值回包全量 configOptions 与运行期通知）。 */
  onModeObserved?: (mode: string) => void;
}

export class AcpSessionError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AcpSessionError';
    this.reason = reason;
  }
}

export function createAcpSessionState(): AcpSessionState {
  return {
    initialized: false,
    agentCapabilities: Object.freeze({}),
    promptCapabilities: Object.freeze({}),
    sessionId: null,
    sessionResumed: false,
    configOptionsReceived: false,
    configOptions: [],
    configRequested: {},
    configObserved: {},
    configWarnings: [],
    modeDecision: undefined,
    modeBaselineObserved: undefined,
    modeNegotiationSettled: false,
    modeRuntimeDrifted: false,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = nonEmptyString(rec['id']);
    if (!id) continue;
    out.push({
      id,
      category: nonEmptyString(rec['category']) ?? undefined,
      currentValue: nonEmptyString(rec['currentValue']) ?? undefined,
      value: nonEmptyString(rec['value']) ?? undefined,
      options: Array.isArray(rec['options']) ? rec['options'] : undefined,
    });
  }
  return out;
}

/** 展平分层或嵌套分组的 configOption 可选值列表。 */
export function flattenConfigOptionValues(options: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(options)) return [];
  const values: string[] = [];
  const walk = (items: readonly unknown[]): void => {
    for (const item of items) {
      if (typeof item === 'string') {
        if (item.trim().length > 0) values.push(item.trim());
        continue;
      }
      const rec = asRecord(item);
      if (!rec) continue;
      const val = nonEmptyString(rec['value']) ?? nonEmptyString(rec['id']);
      if (val && !Array.isArray(rec['options'])) {
        values.push(val);
      }
      if (Array.isArray(rec['options'])) {
        walk(rec['options']);
      }
      if (Array.isArray(rec['values'])) {
        walk(rec['values']);
      }
    }
  };
  walk(options);
  return values;
}

const CONFIG_KEY_ALIASES: Readonly<Record<'model' | 'thought_level' | 'mode', readonly string[]>> = {
  model: ['model'],
  thought_level: ['thought_level', 'thoughtlevel', 'thinking_level', 'reasoning_effort', 'effort'],
  mode: ['mode', 'approval_mode', 'edit_approval_policy'],
};

function extractEchoedModeFromSetResult(raw: unknown, targetOptionId: string): string | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (Array.isArray(rec['configOptions'])) {
    const incoming = normalizeConfigOptions(rec['configOptions']);
    const exact = incoming.find((opt) => opt.id === targetOptionId);
    const matched = exact ?? findMatchingOption(incoming, 'mode');
    return matched ? (nonEmptyString(matched.currentValue ?? matched.value) ?? null) : null;
  }
  const returnedId = nonEmptyString(rec['configId']) ?? nonEmptyString(rec['id']);
  if (returnedId !== null && returnedId !== targetOptionId) {
    return null;
  }
  return nonEmptyString(rec['currentValue']) ?? nonEmptyString(rec['value']);
}

function findMatchingOption(
  options: readonly AcpConfigOption[],
  key: 'model' | 'thought_level' | 'mode',
): AcpConfigOption | undefined {
  const aliases = CONFIG_KEY_ALIASES[key];
  return options.find((opt) => {
    const idLower = opt.id.toLowerCase();
    const catLower = opt.category?.toLowerCase();
    return aliases.includes(idLower) || (catLower !== undefined && aliases.includes(catLower));
  });
}

function mergeConfigOptionsById(
  prev: readonly AcpConfigOption[],
  incoming: readonly AcpConfigOption[],
): { readonly merged: AcpConfigOption[]; readonly updated: AcpConfigOption[] } {
  if (incoming.length === 0) return { merged: [...prev], updated: [] };
  const incomingById = new Map<string, AcpConfigOption>();
  for (const opt of incoming) {
    incomingById.set(opt.id, opt);
  }
  const seenIds = new Set<string>();
  const updated: AcpConfigOption[] = [];
  const merged: AcpConfigOption[] = prev.map((existing) => {
    seenIds.add(existing.id);
    const next = incomingById.get(existing.id);
    if (!next) return existing;
    // 同 id 局部更新省略 category/options 时保留既有元数据，防止只读策略分类在合并后丢失
    const combined: AcpConfigOption = {
      ...existing,
      ...next,
      ...(next.category === undefined && existing.category !== undefined ? { category: existing.category } : {}),
      ...(next.options === undefined && existing.options !== undefined ? { options: existing.options } : {}),
    };
    updated.push(combined);
    return combined;
  });
  for (const [id, opt] of incomingById) {
    if (!seenIds.has(id)) {
      merged.push(opt);
      updated.push(opt);
    }
  }
  return { merged, updated };
}

function recordRuntimeModeObservation(state: AcpSessionState, nextMode: string): void {
  if (!state.modeNegotiationSettled || state.modeRuntimeDrifted) return;
  const baseline = state.modeBaselineObserved ?? null;
  if (state.modeDecision === 'applied' && baseline === null) {
    const reqMode = nonEmptyString(state.configRequested['mode']);
    if (reqMode !== null && nextMode !== reqMode) {
      state.modeRuntimeDrifted = true;
    }
    return;
  }
  if (nextMode !== baseline) {
    state.modeRuntimeDrifted = true;
    return;
  }
  if (state.modeDecision === 'applied') {
    const reqMode = nonEmptyString(state.configRequested['mode']);
    if (reqMode !== null && nextMode !== reqMode) {
      state.modeRuntimeDrifted = true;
    }
  }
}

function applyObservedValuesFromOptions(
  state: AcpSessionState,
  options: readonly AcpConfigOption[],
): void {
  for (const key of ['model', 'thought_level', 'mode'] as const) {
    const opt = findMatchingOption(options, key);
    if (!opt) continue;
    const val = opt.currentValue ?? opt.value;
    if (val !== undefined) {
      state.configObserved[key] = val;
      if (key === 'thought_level') {
        state.configObserved['effort'] = val;
      }
      if (key === 'mode') {
        recordRuntimeModeObservation(state, val);
        state.onModeObserved?.(val);
      }
    }
  }
}

/** 会话打开（session/new / session/resume）完整快照覆盖。 */
function recordObservedFromOptions(
  state: AcpSessionState,
  options: readonly AcpConfigOption[],
): void {
  state.configOptions = options;
  applyObservedValuesFromOptions(state, options);
}

/** 运行期配置更新按 id 合并并仅修正 observed，支持平铺单条 { configId/id, value/currentValue, options? } 更新，严禁整表抹除未回传历史项或覆写 requested。 */
export function applyObservedConfigUpdate(state: AcpSessionState, update: unknown): void {
  const rec = asRecord(update);
  if (!rec) return;
  if (Array.isArray(rec['configOptions'])) {
    const incoming = normalizeConfigOptions(rec['configOptions']);
    const { merged, updated } = mergeConfigOptionsById(state.configOptions, incoming);
    state.configOptions = merged;
    applyObservedValuesFromOptions(state, updated);
    return;
  }
  const configId = nonEmptyString(rec['configId']) ?? nonEmptyString(rec['id']);
  const value = nonEmptyString(rec['currentValue']) ?? nonEmptyString(rec['value']);
  const hasOptions = Array.isArray(rec['options']);
  const category = nonEmptyString(rec['category']) ?? undefined;
  if (!configId || (!value && !hasOptions)) return;

  // 同步回写 state.configOptions（存在则增量合并 value/options/category，缺失则补入），确保只读守卫与配置诊断读到真实最新值
  const existingIdx = state.configOptions.findIndex((o) => o.id === configId);
  if (existingIdx !== -1) {
    state.configOptions = state.configOptions.map((o, idx) =>
      idx === existingIdx
        ? {
            ...o,
            ...(category !== undefined ? { category } : {}),
            ...(value !== null ? { currentValue: value, value } : {}),
            ...(hasOptions ? { options: rec['options'] as readonly unknown[] } : {}),
          }
        : o,
    );
  } else {
    state.configOptions = [
      ...state.configOptions,
      {
        id: configId,
        ...(category !== undefined ? { category } : {}),
        ...(value !== null ? { currentValue: value, value } : {}),
        ...(hasOptions ? { options: rec['options'] as readonly unknown[] } : {}),
      },
    ];
  }

  if (value === null) return;

  const lower = configId.toLowerCase();
  for (const key of ['model', 'thought_level', 'mode'] as const) {
    if (CONFIG_KEY_ALIASES[key].includes(lower)) {
      state.configObserved[key] = value;
      if (key === 'thought_level') {
        state.configObserved['effort'] = value;
      }
      if (key === 'mode') {
        recordRuntimeModeObservation(state, value);
        state.onModeObserved?.(value);
      }
      return;
    }
  }
  const existing = state.configOptions.find((o) => o.id === configId);
  if (existing?.category) {
    const catLower = existing.category.toLowerCase();
    for (const key of ['model', 'thought_level', 'mode'] as const) {
      if (CONFIG_KEY_ALIASES[key].includes(catLower)) {
        state.configObserved[key] = value;
        if (key === 'thought_level') {
          state.configObserved['effort'] = value;
        }
        if (key === 'mode') {
          recordRuntimeModeObservation(state, value);
          state.onModeObserved?.(value);
        }
        return;
      }
    }
  }
}

export interface InitializeAcpOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly timeoutMs?: number;
  readonly onInitialized?: (state: AcpSessionState) => Promise<void> | void;
}

/** 执行 ACP initialize 握手并运行 onInitialized 钩子（如图片能力核验）。 */
export async function initializeAcpSession(
  transport: AcpTransport,
  state: AcpSessionState,
  options: InitializeAcpOptions = {},
): Promise<AcpSessionState> {
  const result = await transport.request<unknown>(
    'initialize',
    {
      protocolVersion: 1,
      clientInfo: {
        name: options.clientName ?? 'agy-overseer',
        version: options.clientVersion ?? OVERSEER_VERSION,
      },
      clientCapabilities: {
        fs: {
          readTextFile: false,
          writeTextFile: false,
        },
        terminal: false,
      },
    },
    { timeoutMs: options.timeoutMs },
  );

  const rec = asRecord(result) ?? {};
  const agentCaps = asRecord(rec['agentCapabilities']) ?? {};
  const promptCaps = asRecord(agentCaps['promptCapabilities']) ?? {};

  state.initialized = true;
  state.agentCapabilities = Object.freeze({ ...agentCaps });
  state.promptCapabilities = Object.freeze({ ...promptCaps });

  if (options.onInitialized) {
    await options.onInitialized(state);
  }
  return state;
}

export interface OpenAcpSessionOptions {
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly acpMcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly timeoutMs?: number;
  readonly onRawOpenResult?: (raw: Readonly<Record<string, unknown>>) => void;
}

/**
 * 打开或恢复 ACP 会话：
 * - 取非空 resumeSessionId，其次 sessionId；存在则只调用 session/resume，失败或返回非空不同 ID 一律报 resume_failed（绝不退回 session/new）；
 * - 否则调用 session/new，返回空 ID 报 session_new_failed；
 * - 两条路径均显式传 mcpServers（默认 []）；resume 未返回 configOptions 时保留此前回放观察值。
 */
export async function openAcpSession(
  transport: AcpTransport,
  state: AcpSessionState,
  options: OpenAcpSessionOptions,
): Promise<string> {
  const targetResumeId =
    nonEmptyString(options.resumeSessionId) ?? nonEmptyString(options.sessionId);
  const mcpServers = options.mcpServers ?? options.acpMcpServers ?? [];

  if (targetResumeId) {
    let appliedResumeOpen = false;
    const applyResumeOpenResult = (raw: unknown): void => {
      if (appliedResumeOpen) return;
      appliedResumeOpen = true;
      const r = asRecord(raw) ?? {};
      const retId = nonEmptyString(r['sessionId']);
      if (retId !== null && retId !== targetResumeId) return;
      state.sessionId = retId ?? targetResumeId;
      state.sessionResumed = true;
      if (Array.isArray(r['configOptions'])) {
        state.configOptionsReceived = true;
        recordObservedFromOptions(state, normalizeConfigOptions(r['configOptions']));
      }
    };
    let rawResult: unknown;
    try {
      rawResult = await transport.request<unknown>(
        'session/resume',
        {
          sessionId: targetResumeId,
          cwd: options.cwd,
          mcpServers: [...mcpServers],
        },
        { timeoutMs: options.timeoutMs, onResponse: applyResumeOpenResult },
      );
    } catch (err) {
      throw new AcpSessionError(
        'resume_failed',
        `session/resume 失败（sessionId=${targetResumeId}）：${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    const rec = asRecord(rawResult) ?? {};
    const returnedId = nonEmptyString(rec['sessionId']);
    if (returnedId !== null && returnedId !== targetResumeId) {
      throw new AcpSessionError(
        'resume_failed',
        `session/resume 返回了不匹配的 sessionId（expected=${targetResumeId}, actual=${returnedId}）。`,
      );
    }

    applyResumeOpenResult(rawResult);
    options.onRawOpenResult?.(rec);
    return state.sessionId!;
  }

  let appliedNewOpen = false;
  const applyNewOpenResult = (raw: unknown): void => {
    if (appliedNewOpen) return;
    appliedNewOpen = true;
    const r = asRecord(raw) ?? {};
    const nid = nonEmptyString(r['sessionId']);
    if (!nid) return;
    state.sessionId = nid;
    state.sessionResumed = false;
    if (Array.isArray(r['configOptions'])) {
      state.configOptionsReceived = true;
      recordObservedFromOptions(state, normalizeConfigOptions(r['configOptions']));
    }
  };
  let rawNew: unknown;
  try {
    rawNew = await transport.request<unknown>(
      'session/new',
      {
        cwd: options.cwd,
        mcpServers: [...mcpServers],
      },
      { timeoutMs: options.timeoutMs, onResponse: applyNewOpenResult },
    );
  } catch (err) {
    throw new AcpSessionError(
      'session_new_failed',
      `session/new 失败：${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }

  const rec = asRecord(rawNew) ?? {};
  const newId = nonEmptyString(rec['sessionId']);
  if (!newId) {
    throw new AcpSessionError('session_new_failed', 'session/new 未返回有效的非空 sessionId。');
  }

  applyNewOpenResult(rawNew);
  options.onRawOpenResult?.(rec);
  return newId;
}

export interface ApplyConfigOptionsInput {
  readonly model?: string;
  readonly thoughtLevel?: string;
  /** 三态模式：undefined=默认 'auto'；非空字符串=按值协商；null=沿用宿主默认且不主动下发 set_config_option(mode)。 */
  readonly mode?: string | null;
  readonly timeoutMs?: number;
  /**
   * 强校验可执行模型已就绪（供 agy-acp 开启，默认 false）：
   * - 显式请求 model 不在完整宿主 allowedValues、session/set_config_option(model) 报错、实测 observed.model 与请求不符，
   *   或 session/new（含显式返回 configOptions 的 resume）缺少可用 model / 最终 observed.model 为空时抛 AcpSessionError('model_unavailable')；
   * - session/resume 省略 configOptions 或 thought_level 降级仍保持 best-effort。
   */
  readonly requireModelReady?: boolean;
  /**
   * 写任务强校验 mode（供 agy-acp access==='write' 开启，默认 false）：
   * - 请求 mode 不在完整宿主 allowedValues、session/set_config_option(mode) 报错或实测不符时抛 AcpSessionError('mode_unsupported')；
   * - 严禁自动切换为其他未请求模式。
   */
  readonly requireWriteModeReady?: boolean;
  /** 当为 true 时跳过 mode 项的 session/set_config_option 下发（如 AGY 只读路径禁止主动切 plan/default/accept-edits）。 */
  readonly skipModeConfig?: boolean;
  /** 明确当前为只读模式策略（缺省按 !requireWriteModeReady 推断），仅在只读策略且完整列表确证不支持时记 readonly_option_unsupported。 */
  readonly readonlyModePolicy?: boolean;
}

function formatAllowedValuesDisplay(fullAllowed: readonly string[]): string {
  const clipped = clipAllowedValuesForDisplay(fullAllowed);
  if (clipped.values.length === 0) return '（宿主未提供可选值）';
  return clipped.truncated
    ? `${clipped.values.join(', ')} 等共 ${clipped.total} 项`
    : clipped.values.join(', ');
}

function pushUniqueConfigWarning(state: AcpSessionState, warning: string): void {
  if (!state.configWarnings.includes(warning)) {
    state.configWarnings.push(warning);
  }
}

/** 校验 ACP 会话模型就绪状态与显式模型一致性（供 agy-acp 启前与 beforePromptWrite 终核复用，使用完整未截断 allowedValues）。 */
export function assertAcpModelReady(
  state: AcpSessionState,
  modelSetError?: unknown,
  requestedModel?: string | null,
): void {
  if (modelSetError !== undefined) {
    const detail = modelSetError instanceof Error ? modelSetError.message : String(modelSetError);
    throw new AcpSessionError('model_unavailable', `设置 ACP 模型选项失败：${detail}`, modelSetError);
  }

  const reqModel = nonEmptyString(requestedModel ?? state.configRequested['model']);
  const observedModel = nonEmptyString(state.configObserved['model']);
  const modelOption = findMatchingOption(state.configOptions, 'model');
  const fullAllowed = modelOption ? flattenConfigOptionValues(modelOption.options) : [];

  if (reqModel !== null) {
    if (fullAllowed.length > 0 && !fullAllowed.includes(reqModel)) {
      pushUniqueConfigWarning(state, `config_value_unsupported:model=${reqModel}`);
      throw new AcpSessionError(
        'model_unavailable',
        `请求的模型 "${reqModel}" 不在宿主可选列表中（可选：${formatAllowedValuesDisplay(fullAllowed)}），已启前阻断并禁止静默降档。`,
      );
    }
    if (observedModel !== null && observedModel !== reqModel) {
      pushUniqueConfigWarning(state, `config_drift:model=${observedModel}`);
      throw new AcpSessionError(
        'model_unavailable',
        `请求的模型 "${reqModel}" 未生效（宿主实测模型为 "${observedModel}"），已启前阻断并禁止静默降档。`,
      );
    }
  }

  const enforcePresence = !state.sessionResumed || state.configOptionsReceived;
  if (!enforcePresence) return;

  if (!modelOption && !observedModel) {
    pushUniqueConfigWarning(state, 'config_option_missing:model');
    throw new AcpSessionError(
      'model_unavailable',
      'ACP 会话缺少可用 model 配置选项（服务端模型列表可能因启动期网络异常未就绪），已阻断发送 prompt。',
    );
  }
  if (!observedModel) {
    pushUniqueConfigWarning(state, 'config_observed_missing:model');
    throw new AcpSessionError(
      'model_unavailable',
      'ACP 会话未观察到有效模型（observed.model 为空），已阻断发送 prompt。',
    );
  }
}

/** 校验写任务请求 mode 是否受宿主完整 allowedValues 支持且已生效（严禁自动改切未请求 mode）。 */
export function assertAcpWriteModeReady(
  state: AcpSessionState,
  modeSetError?: unknown,
  requestedMode?: string | null,
): void {
  if (
    modeSetError === undefined &&
    (requestedMode === null ||
      (requestedMode === undefined && state.modeDecision === 'host_default_preserved'))
  ) {
    return;
  }
  const reqMode = nonEmptyString(requestedMode ?? state.configRequested['mode']) ?? 'auto';
  const modeOption = findMatchingOption(state.configOptions, 'mode');
  const fullAllowed = modeOption ? flattenConfigOptionValues(modeOption.options) : [];
  const observedMode = nonEmptyString(state.configObserved['mode']);
  const allowedHint =
    fullAllowed.length > 0 ? `宿主可选 mode：${formatAllowedValuesDisplay(fullAllowed)}。` : '';
  const configGuide =
    '请在 workers.json 对应槽位（slots.<id>.mode 或 presets[].mode）中配置宿主支持的写模式（严禁自动切换未请求模式）。';

  if (modeSetError !== undefined) {
    const rawDetail = modeSetError instanceof Error ? modeSetError.message : String(modeSetError);
    const detail = rawDetail.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
    const clippedDetail = detail.length > 160 ? `${detail.slice(0, 159)}…` : detail;
    throw new AcpSessionError(
      'mode_unsupported',
      `写任务设置 mode="${reqMode}" 失败。${configGuide}${allowedHint}宿主报错：${clippedDetail}`,
      modeSetError,
    );
  }
  if (state.modeDecision === 'observed_mismatch') {
    const mismatchObserved = nonEmptyString(state.modeBaselineObserved) ?? observedMode ?? 'unknown';
    pushUniqueConfigWarning(state, `config_drift:mode=${mismatchObserved}`);
    throw new AcpSessionError(
      'mode_unsupported',
      `写任务请求的 mode="${reqMode}" 未生效（设值回包实测 mode="${mismatchObserved}"）。${configGuide}${allowedHint}`,
    );
  }
  if (fullAllowed.length > 0 && !fullAllowed.includes(reqMode)) {
    pushUniqueConfigWarning(state, `config_value_unsupported:mode=${reqMode}`);
    throw new AcpSessionError(
      'mode_unsupported',
      `写任务请求的 mode="${reqMode}" 不受宿主支持。${configGuide}${allowedHint}`,
    );
  }
  if (observedMode !== null && observedMode !== reqMode) {
    pushUniqueConfigWarning(state, `config_drift:mode=${observedMode}`);
    throw new AcpSessionError(
      'mode_unsupported',
      `写任务请求的 mode="${reqMode}" 未生效（宿主实测 mode="${observedMode}"）。${configGuide}${allowedHint}`,
    );
  }
}

/**
 * 按 model -> thought_level -> mode（默认 'auto'）顺序尝试 session/set_config_option：
 * - 跳过不存在或明确不支持的值；
 * - 设置失败记录警告并继续执行（requireModelReady / requireWriteModeReady 开启时分别对 model / 写 mode 执行 Fail-Closed）；
 * - 如实分离记录 requested 与 observed，严禁伪造已生效配置。
 */
export async function applyAcpSessionConfig(
  transport: AcpTransport,
  state: AcpSessionState,
  input: ApplyConfigOptionsInput = {},
): Promise<AcpConfigSnapshot> {
  if (!state.sessionId) {
    return getAcpConfigSnapshot(state);
  }

  const desired: Array<{ readonly key: 'model' | 'thought_level' | 'mode'; readonly value: string | null }> = [
    { key: 'model', value: nonEmptyString(input.model) },
    { key: 'thought_level', value: nonEmptyString(input.thoughtLevel) },
  ];
  if (input.mode !== null && input.skipModeConfig !== true) {
    desired.push({ key: 'mode', value: nonEmptyString(input.mode) ?? 'auto' });
  }
  const isReadonlyModePolicy = input.readonlyModePolicy ?? input.requireWriteModeReady !== true;

  for (const item of desired) {
    let modelSetError: unknown;
    let modeSetError: unknown;
    if (item.value) {
      state.configRequested[item.key] = item.value;

      const option = findMatchingOption(state.configOptions, item.key);
      if (!option) {
        pushUniqueConfigWarning(state, `config_option_missing:${item.key}`);
        if (item.key === 'mode') {
          state.modeDecision = 'option_missing';
          state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
          state.modeNegotiationSettled = true;
          state.modeRuntimeDrifted = false;
        }
      } else {
        const allowedValues = flattenConfigOptionValues(option.options);
        if (allowedValues.length > 0 && !allowedValues.includes(item.value)) {
          pushUniqueConfigWarning(state, `config_value_unsupported:${item.key}=${item.value}`);
          if (item.key === 'mode') {
            state.modeDecision = isReadonlyModePolicy ? 'readonly_option_unsupported' : undefined;
            state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
            state.modeNegotiationSettled = true;
            state.modeRuntimeDrifted = false;
          }
        } else {
          try {
            // 同步应用 RPC 回包/报错并立刻落定 mode 协商决策与基线：
            // - 仅当回包显式回显了不同于请求值的 mode 才判 observed_mismatch（空回包 {} 不得把旧模式误认作失配）；
            // - 错误响应经 onErrorResponse 同步锁存 rpc_failed 与基线，防同 stdout 块后续 default -> auto 通知遗失漂移。
            let appliedSet = false;
            const applySetResult = (raw: unknown): void => {
              if (appliedSet) return;
              appliedSet = true;
              const rec = asRecord(raw);
              const echoedMode =
                item.key === 'mode' ? extractEchoedModeFromSetResult(raw, option.id) : null;
              if (rec && Array.isArray(rec['configOptions'])) {
                applyObservedConfigUpdate(state, rec);
              } else if (rec) {
                applyObservedConfigUpdate(state, {
                  ...rec,
                  configId: option.id,
                });
              }
              if (item.key === 'mode') {
                state.modeDecision =
                  echoedMode !== null && echoedMode !== item.value
                    ? 'observed_mismatch'
                    : 'applied';
                state.modeBaselineObserved = echoedMode;
                state.modeNegotiationSettled = true;
                state.modeRuntimeDrifted = false;
              }
            };
            const settleModeFromRpcError = (): void => {
              if (item.key !== 'mode') return;
              // 实际设值 RPC 失败永久锁存 rpc_failed，绝不被后续巧合匹配的 observed.mode 掩盖
              state.modeDecision = 'rpc_failed';
              if (!state.modeNegotiationSettled) {
                state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
                state.modeNegotiationSettled = true;
                state.modeRuntimeDrifted = false;
              }
            };
            const res = await transport.request<unknown>(
              'session/set_config_option',
              {
                sessionId: state.sessionId,
                configId: option.id,
                value: item.value,
              },
              {
                timeoutMs: input.timeoutMs,
                onResponse: applySetResult,
                onErrorResponse: settleModeFromRpcError,
              },
            );
            applySetResult(res);
          } catch (err) {
            pushUniqueConfigWarning(
              state,
              `config_set_failed:${item.key}:${err instanceof Error ? err.message : String(err)}`,
            );
            if (item.key === 'model') {
              modelSetError = err;
            } else if (item.key === 'mode') {
              modeSetError = err;
              if (state.modeDecision !== 'rpc_failed' || !state.modeNegotiationSettled) {
                state.modeDecision = 'rpc_failed';
                if (!state.modeNegotiationSettled) {
                  state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
                  state.modeNegotiationSettled = true;
                  state.modeRuntimeDrifted = false;
                }
              }
            }
          }
        }
      }
    }

    if (item.key === 'model' && input.requireModelReady === true) {
      assertAcpModelReady(state, modelSetError, item.value);
    }
    if (item.key === 'mode' && input.requireWriteModeReady === true) {
      assertAcpWriteModeReady(state, modeSetError, item.value);
    }
  }

  if (input.mode === null) {
    state.configRequested['mode'] = null;
    state.modeDecision = 'host_default_preserved';
    state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
    state.modeNegotiationSettled = true;
    state.modeRuntimeDrifted = false;
  } else if (input.skipModeConfig === true) {
    const requestedMode = nonEmptyString(input.mode);
    if (requestedMode !== null) {
      state.configRequested['mode'] = requestedMode;
    }
    state.modeDecision = 'readonly_skipped';
    state.modeBaselineObserved = nonEmptyString(state.configObserved['mode']);
    state.modeNegotiationSettled = true;
    state.modeRuntimeDrifted = false;
  }

  return getAcpConfigSnapshot(state);
}

export function getAcpConfigSnapshot(state: AcpSessionState): AcpConfigSnapshot {
  return {
    requested: { ...state.configRequested },
    observed: { ...state.configObserved },
  };
}
