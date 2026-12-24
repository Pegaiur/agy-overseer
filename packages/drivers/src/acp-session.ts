// packages/drivers/src/acp-session.ts — ACP initialize / session/resume / session/new 与配置选项协商

import { OVERSEER_VERSION, type AcpConfigSnapshot } from '@ovsr/protocol';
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

function recordObservedFromOptions(
  state: AcpSessionState,
  options: readonly AcpConfigOption[],
): void {
  state.configOptions = options;
  for (const key of ['model', 'thought_level', 'mode'] as const) {
    const opt = findMatchingOption(options, key);
    if (!opt) continue;
    const val = opt.currentValue ?? opt.value;
    if (val !== undefined) {
      state.configObserved[key] = val;
    }
  }
}

/** 运行期配置更新仅修正 observed，严禁覆写 requested 或伪造已生效配置。 */
export function applyObservedConfigUpdate(state: AcpSessionState, update: unknown): void {
  const rec = asRecord(update);
  if (!rec) return;
  if (Array.isArray(rec['configOptions'])) {
    recordObservedFromOptions(state, normalizeConfigOptions(rec['configOptions']));
    return;
  }
  const configId = nonEmptyString(rec['configId']) ?? nonEmptyString(rec['id']);
  const value = nonEmptyString(rec['currentValue']) ?? nonEmptyString(rec['value']);
  if (!configId || !value) return;

  // 同步回写 state.configOptions（存在则更新，缺失则补入），确保只读守卫与回放读到真实最新值
  const existingIdx = state.configOptions.findIndex((o) => o.id === configId);
  if (existingIdx !== -1) {
    state.configOptions = state.configOptions.map((o, idx) =>
      idx === existingIdx ? { ...o, currentValue: value, value } : o,
    );
  } else {
    state.configOptions = [
      ...state.configOptions,
      {
        id: configId,
        category: nonEmptyString(rec['category']) ?? undefined,
        currentValue: value,
        value,
      },
    ];
  }

  const lower = configId.toLowerCase();
  for (const key of ['model', 'thought_level', 'mode'] as const) {
    if (CONFIG_KEY_ALIASES[key].includes(lower)) {
      state.configObserved[key] = value;
      return;
    }
  }
  const existing = state.configOptions.find((o) => o.id === configId);
  if (existing?.category) {
    const catLower = existing.category.toLowerCase();
    for (const key of ['model', 'thought_level', 'mode'] as const) {
      if (CONFIG_KEY_ALIASES[key].includes(catLower)) {
        state.configObserved[key] = value;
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
    let rawResult: unknown;
    try {
      rawResult = await transport.request<unknown>(
        'session/resume',
        {
          sessionId: targetResumeId,
          cwd: options.cwd,
          mcpServers: [...mcpServers],
        },
        { timeoutMs: options.timeoutMs },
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

    state.sessionId = returnedId ?? targetResumeId;
    state.sessionResumed = true;
    if (Array.isArray(rec['configOptions'])) {
      state.configOptionsReceived = true;
      recordObservedFromOptions(state, normalizeConfigOptions(rec['configOptions']));
    }
    options.onRawOpenResult?.(rec);
    return state.sessionId;
  }

  let rawNew: unknown;
  try {
    rawNew = await transport.request<unknown>(
      'session/new',
      {
        cwd: options.cwd,
        mcpServers: [...mcpServers],
      },
      { timeoutMs: options.timeoutMs },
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

  state.sessionId = newId;
  state.sessionResumed = false;
  if (Array.isArray(rec['configOptions'])) {
    state.configOptionsReceived = true;
    recordObservedFromOptions(state, normalizeConfigOptions(rec['configOptions']));
  }
  options.onRawOpenResult?.(rec);
  return newId;
}

export interface ApplyConfigOptionsInput {
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly timeoutMs?: number;
  /**
   * 强校验可执行模型已就绪（供 agy-acp 开启，默认 false）：
   * - session/set_config_option(model) 报 RPC 错误，或 session/new（含显式返回 configOptions 的 resume）缺少可用 model / 最终 observed.model 为空时抛 AcpSessionError('model_unavailable')；
   * - session/resume 省略 configOptions 或 thought_level/mode 降级仍保持 best-effort。
   */
  readonly requireModelReady?: boolean;
}

/** 校验 ACP 会话模型就绪状态（供 agy-acp 启前 Fail-Closed 门禁复用）。 */
export function assertAcpModelReady(state: AcpSessionState, modelSetError?: unknown): void {
  if (modelSetError !== undefined) {
    const detail = modelSetError instanceof Error ? modelSetError.message : String(modelSetError);
    throw new AcpSessionError('model_unavailable', `设置 ACP 模型选项失败：${detail}`, modelSetError);
  }

  const enforcePresence = !state.sessionResumed || state.configOptionsReceived;
  if (!enforcePresence) return;

  const observedModel = nonEmptyString(state.configObserved['model']);
  const modelOption = findMatchingOption(state.configOptions, 'model');
  if (!modelOption && !observedModel) {
    if (!state.configWarnings.includes('config_option_missing:model')) {
      state.configWarnings.push('config_option_missing:model');
    }
    throw new AcpSessionError(
      'model_unavailable',
      'ACP 会话缺少可用 model 配置选项（服务端模型列表可能因启动期网络异常未就绪），已阻断发送 prompt。',
    );
  }
  if (!observedModel) {
    if (!state.configWarnings.includes('config_observed_missing:model')) {
      state.configWarnings.push('config_observed_missing:model');
    }
    throw new AcpSessionError(
      'model_unavailable',
      'ACP 会话未观察到有效模型（observed.model 为空），已阻断发送 prompt。',
    );
  }
}

/**
 * 按 model -> thought_level -> mode（默认 'auto'）顺序尝试 session/set_config_option：
 * - 跳过不存在或明确不支持的值；
 * - 设置失败记录警告并继续执行（requireModelReady 开启时对 model 就绪态与设置失败执行 Fail-Closed）；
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

  const desired: ReadonlyArray<{ readonly key: 'model' | 'thought_level' | 'mode'; readonly value: string | null }> = [
    { key: 'model', value: nonEmptyString(input.model) },
    { key: 'thought_level', value: nonEmptyString(input.thoughtLevel) },
    { key: 'mode', value: nonEmptyString(input.mode) ?? 'auto' },
  ];

  for (const item of desired) {
    let modelSetError: unknown;
    if (item.value) {
      state.configRequested[item.key] = item.value;

      const option = findMatchingOption(state.configOptions, item.key);
      if (!option) {
        state.configWarnings.push(`config_option_missing:${item.key}`);
      } else {
        const allowedValues = flattenConfigOptionValues(option.options);
        if (allowedValues.length > 0 && !allowedValues.includes(item.value)) {
          state.configWarnings.push(`config_value_unsupported:${item.key}=${item.value}`);
        } else {
          try {
            const res = await transport.request<unknown>(
              'session/set_config_option',
              {
                sessionId: state.sessionId,
                configId: option.id,
                value: item.value,
              },
              { timeoutMs: input.timeoutMs },
            );
            const rec = asRecord(res);
            if (rec && Array.isArray(rec['configOptions'])) {
              recordObservedFromOptions(state, normalizeConfigOptions(rec['configOptions']));
            } else if (rec) {
              applyObservedConfigUpdate(state, {
                configId: option.id,
                value: nonEmptyString(rec['value']) ?? nonEmptyString(rec['currentValue']) ?? undefined,
              });
            }
          } catch (err) {
            state.configWarnings.push(
              `config_set_failed:${item.key}:${err instanceof Error ? err.message : String(err)}`,
            );
            if (item.key === 'model') {
              modelSetError = err;
            }
          }
        }
      }
    }

    if (item.key === 'model' && input.requireModelReady === true) {
      assertAcpModelReady(state, modelSetError);
    }
  }

  return getAcpConfigSnapshot(state);
}

export function getAcpConfigSnapshot(state: AcpSessionState): AcpConfigSnapshot {
  return {
    requested: { ...state.configRequested },
    observed: { ...state.configObserved },
  };
}
