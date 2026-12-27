// packages/protocol/src/execution-summary.ts — 零依赖实跑档位单源解析（requested / observed 严格三态，零 node:*、零 DOM）

export interface ExecutionSpec {
  readonly model: string | null;
  readonly effort: string | null;
}

export interface ExecutionSummary {
  readonly adapter: string;
  readonly requested: ExecutionSpec;
  readonly observed: ExecutionSpec;
}

export interface ExecutionSummaryInput {
  readonly adapter: string;
  readonly input?: Readonly<Record<string, unknown>> | null;
  readonly execution?: Readonly<Record<string, unknown>> | null;
  readonly binding?: Readonly<Record<string, unknown>> | null;
}

const MODEL_KEYS = ['model'] as const;
const EFFORT_KEYS = ['reasoningEffort', 'effort', 'thought_level', 'thoughtLevel'] as const;
const CODEX_LEGACY_EFFORT_KEYS = ['reasoningEffort'] as const;

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

/**
 * 严格三态字段读取：
 * - 命中非空字符串立即返回去空白后的值；
 * - 命中显式 `null` 或其他已定义无效值（空白字符串/非字符串）立即返回 `null`（向上层传递终止信号，绝不向低优先级兜底）；
 * - 仅键不存在或值为 `undefined` 时返回 `undefined` 继续向下查。
 */
function readTriStateString(
  container: unknown,
  keys: readonly string[],
): string | null | undefined {
  const obj = asPlainRecord(container);
  if (!obj) return undefined;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const val = obj[key];
    if (val === undefined) continue;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }
  return undefined;
}

function resolveTriStateChain(
  layers: readonly { readonly container: unknown; readonly keys: readonly string[] }[],
): string | null {
  for (const layer of layers) {
    const found = readTriStateString(layer.container, layer.keys);
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * 统一解析单次 Run 的请求档位（requested）与实跑观测档位（observed）：
 * - 严守三态停止语义：任意层出现显式 `null` 立即停止回退并返回 `null`（守住 Codex `model/rerouted` 清空 `observed.effort = null`）；
 * - `observed` 未观测一律返回 `null`，绝不回填 `requested` 或目录预设；
 * - `binding.reasoningEffort` 历史镜像兜底严格限定于 `adapter === 'codex-gpt'`。
 */
export function resolveExecutionSummary(source: ExecutionSummaryInput): ExecutionSummary {
  const adapter = typeof source.adapter === 'string' ? source.adapter.trim() : '';
  const input = asPlainRecord(source.input);
  const execution = asPlainRecord(source.execution);
  const binding = asPlainRecord(source.binding);
  const bindingCfg = asPlainRecord(binding?.['config']);

  const requestedModel = resolveTriStateChain([
    { container: binding?.['requested'], keys: MODEL_KEYS },
    { container: bindingCfg?.['requested'], keys: MODEL_KEYS },
    { container: execution, keys: MODEL_KEYS },
    { container: input, keys: MODEL_KEYS },
  ]);

  const requestedEffort = resolveTriStateChain([
    { container: binding?.['requested'], keys: EFFORT_KEYS },
    { container: bindingCfg?.['requested'], keys: EFFORT_KEYS },
    { container: execution, keys: EFFORT_KEYS },
    { container: input, keys: EFFORT_KEYS },
  ]);

  const observedModel = resolveTriStateChain([
    { container: execution?.['observed'], keys: MODEL_KEYS },
    { container: binding?.['observed'], keys: MODEL_KEYS },
    { container: bindingCfg?.['observed'], keys: MODEL_KEYS },
    { container: binding, keys: MODEL_KEYS },
  ]);

  const observedEffortLayers: Array<{
    readonly container: unknown;
    readonly keys: readonly string[];
  }> = [
    { container: execution?.['observed'], keys: EFFORT_KEYS },
    { container: binding?.['observed'], keys: EFFORT_KEYS },
    { container: bindingCfg?.['observed'], keys: EFFORT_KEYS },
  ];
  if (adapter === 'codex-gpt') {
    observedEffortLayers.push({ container: binding, keys: CODEX_LEGACY_EFFORT_KEYS });
  }
  const observedEffort = resolveTriStateChain(observedEffortLayers);

  return {
    adapter,
    requested: {
      model: requestedModel,
      effort: requestedEffort,
    },
    observed: {
      model: observedModel,
      effort: observedEffort,
    },
  };
}
