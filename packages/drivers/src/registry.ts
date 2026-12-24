// packages/drivers/src/registry.ts — 驱动注册表（三平级静态能力表、探测归一化与能力交集校验）

import {
  ContractError,
  ERROR_CODES,
  type DriverCapabilitiesRequirement,
  type DriverProbeOptionsPort,
  type DriverProbeResult,
  type DriverRegistryPort,
  type DriverStaticCapabilities,
  type EffectiveCapabilitiesResult,
  type PartialDriverCapabilities,
} from '@ovsr/protocol';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  resolveDriverProbeTimeoutMs,
} from '@ovsr/platform';
import { createAgyAcpDriver, type AgyAcpDriverOptions } from './agy-acp.ts';
import { DRIVER_IDS, STATIC_DRIVER_CAPABILITIES, type DriverId } from './capabilities.ts';
import { createCodexGptDriver, type CodexGptDriverOptions } from './codex-gpt.ts';
import { createHermesAcpDriver, type HermesAcpDriverOptions } from './hermes-acp.ts';
import type { SourceRunRecordLike } from './source-context.ts';
import type { DriverAdapter } from './types.ts';

export { DRIVER_IDS, STATIC_DRIVER_CAPABILITIES, type DriverId };

export const PROBE_CACHE_SUCCESS_TTL_MS = 60_000;
export const PROBE_CACHE_FAILURE_TTL_MS = 5_000;
export const HERMES_CATALOG_PROBE_BUDGET_MS = DEFAULT_DRIVER_PROBE_TIMEOUT_MS;

const CACHED_PROBE_DRIVER_IDS: ReadonlySet<string> = new Set(['codex-gpt', 'hermes-acp']);

export interface DriverRegistryOptions {
  readonly now?: () => number;
  readonly enableProbeCache?: boolean;
  readonly env?: Readonly<Record<string, unknown>>;
}

export interface ProbeOptions extends DriverProbeOptionsPort {}

export interface DefaultDriverRegistryOptions extends DriverRegistryOptions {
  /** 设为 true 时注入全部三平级真实驱动（agy-acp / codex-gpt / hermes-acp）；默认 false 保持纯静态描述符注册表兼容。 */
  readonly includeAdapters?: boolean;
  readonly baseTempDir?: string;
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
  readonly resolveSourceRun?: (sourceRunId: string) => SourceRunRecordLike | null;
  readonly agy?: AgyAcpDriverOptions;
  readonly codex?: CodexGptDriverOptions;
  readonly hermes?: HermesAcpDriverOptions;
}

export interface DriverDescriptor {
  readonly id: DriverId;
  readonly label: string;
  readonly transport: 'acp' | 'stdio';
  readonly implemented: boolean;
  readonly capabilities?: DriverStaticCapabilities;
}

export interface ResolveEffectiveCapabilitiesOptions {
  readonly probeResult?: DriverProbeResult;
  readonly required?: DriverCapabilitiesRequirement;
  readonly probeMap?: Readonly<Record<string, DriverProbeResult>>;
}

function isCanonicalDriverId(id: string): id is DriverId {
  return (DRIVER_IDS as readonly string[]).includes(id);
}

/** 按驱动 ID 补全静态能力声明；三平级驱动返回权威表，其余自定义/测试驱动返回保守默认。 */
export function getDriverCapabilities(
  id: string,
  overrides?: PartialDriverCapabilities,
): DriverStaticCapabilities {
  const base: DriverStaticCapabilities = isCanonicalDriverId(id)
    ? STATIC_DRIVER_CAPABILITIES[id]
    : {
        adapter: id,
        role: 'acp',
        stop: 'process',
        inlinePeer: false,
        resumeSession: false,
        supportsImages: false,
        supportsWorktree: false,
        memoryIsolation: 'none',
        defaultMemoryScope: null,
      };

  if (!overrides) return base;

  const memoryIsolation = overrides.memoryIsolation ?? base.memoryIsolation;
  const defaultMemoryScope =
    memoryIsolation === 'none'
      ? null
      : (overrides.defaultMemoryScope !== undefined
          ? overrides.defaultMemoryScope
          : base.defaultMemoryScope);

  return Object.freeze({
    adapter: overrides.adapter ?? base.adapter,
    role: overrides.role ?? base.role,
    stop: overrides.stop !== undefined ? overrides.stop : base.stop,
    inlinePeer: overrides.inlinePeer ?? base.inlinePeer,
    resumeSession: overrides.resumeSession ?? base.resumeSession,
    supportsImages: overrides.supportsImages ?? base.supportsImages,
    supportsWorktree: overrides.supportsWorktree ?? base.supportsWorktree,
    memoryIsolation,
    defaultMemoryScope,
  });
}

/**
 * 静态声明与实时探测求交集：
 * - 布尔能力只允许收窄（static && probed），探测企图放宽时保持 false 并记录 warning；
 * - stop 冲突取 null；
 * - memoryIsolation 冲突取 'none'（并同步将 defaultMemoryScope 置 null）。
 */
export function intersectCapabilities(
  staticCaps: DriverStaticCapabilities,
  probedCaps?: PartialDriverCapabilities,
): { readonly capabilities: DriverStaticCapabilities; readonly warnings: readonly string[] } {
  if (!probedCaps) {
    return { capabilities: staticCaps, warnings: [] };
  }

  const warnings: string[] = [];

  const narrowBool = (
    key: 'inlinePeer' | 'resumeSession' | 'supportsImages' | 'supportsWorktree',
  ): boolean => {
    const sVal = staticCaps[key];
    const pVal = probedCaps[key];
    if (pVal === undefined) return sVal;
    if (!sVal && pVal) {
      warnings.push(`capability_${key}_widening_ignored`);
      return false;
    }
    if (sVal && !pVal) {
      warnings.push(`capability_${key}_narrowed`);
      return false;
    }
    return sVal && pVal;
  };

  let stop = staticCaps.stop;
  if (probedCaps.stop !== undefined && probedCaps.stop !== staticCaps.stop) {
    stop = null;
    warnings.push(
      `capability_stop_conflict:${String(staticCaps.stop)}!=${String(probedCaps.stop)}`,
    );
  }

  let memoryIsolation = staticCaps.memoryIsolation;
  if (
    probedCaps.memoryIsolation !== undefined &&
    probedCaps.memoryIsolation !== staticCaps.memoryIsolation
  ) {
    memoryIsolation = 'none';
    warnings.push(
      `capability_memoryIsolation_conflict:${staticCaps.memoryIsolation}!=${probedCaps.memoryIsolation}`,
    );
  }

  let defaultMemoryScope = staticCaps.defaultMemoryScope;
  if (memoryIsolation === 'none') {
    defaultMemoryScope = null;
  } else if (
    probedCaps.defaultMemoryScope !== undefined &&
    probedCaps.defaultMemoryScope !== staticCaps.defaultMemoryScope
  ) {
    defaultMemoryScope = null;
    warnings.push('capability_defaultMemoryScope_conflict');
  }

  const capabilities: DriverStaticCapabilities = Object.freeze({
    adapter: staticCaps.adapter,
    role: staticCaps.role,
    stop,
    inlinePeer: narrowBool('inlinePeer'),
    resumeSession: narrowBool('resumeSession'),
    supportsImages: narrowBool('supportsImages'),
    supportsWorktree: narrowBool('supportsWorktree'),
    memoryIsolation,
    defaultMemoryScope,
  });

  return { capabilities, warnings };
}

function checkRequirements(
  caps: DriverStaticCapabilities,
  required?: DriverCapabilitiesRequirement,
): string[] {
  if (!required) return [];
  const unsatisfied: string[] = [];
  if (required.inlinePeer === true && !caps.inlinePeer) {
    unsatisfied.push('inlinePeer');
  }
  if (required.resumeSession === true && !caps.resumeSession) {
    unsatisfied.push('resumeSession');
  }
  if (required.supportsImages === true && !caps.supportsImages) {
    unsatisfied.push('supportsImages');
  }
  if (required.supportsWorktree === true && !caps.supportsWorktree) {
    unsatisfied.push('supportsWorktree');
  }
  if (required.stop !== undefined && caps.stop !== required.stop) {
    unsatisfied.push(`stop:${required.stop}`);
  }
  if (
    required.memoryIsolation !== undefined &&
    caps.memoryIsolation !== required.memoryIsolation
  ) {
    unsatisfied.push(`memoryIsolation:${required.memoryIsolation}`);
  }
  return unsatisfied;
}

function assertValidDriverId(id: string): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, '驱动 ID 不能为空白字符串。');
  }
  return id.trim();
}

interface ProbeCacheEntry {
  readonly result: DriverProbeResult;
  readonly expiresAt: number;
  readonly timeoutMs?: number;
}

function isStaleShortTimeoutFailure(
  cached: ProbeCacheEntry,
  requestedTimeoutMs: number | undefined,
): boolean {
  return (
    cached.result.available === false &&
    cached.result.reason === 'ETIMEDOUT' &&
    requestedTimeoutMs !== undefined &&
    cached.timeoutMs !== undefined &&
    requestedTimeoutMs > cached.timeoutMs
  );
}

export class DriverRegistry implements DriverRegistryPort {
  readonly #drivers = new Map<DriverId, DriverDescriptor>();
  readonly #adapters = new Map<string, DriverAdapter>();
  readonly #probeCache = new Map<string, ProbeCacheEntry>();
  readonly #probeGen = new Map<string, number>();
  readonly #now: () => number;
  readonly #enableProbeCache: boolean;
  readonly #env?: Readonly<Record<string, unknown>>;

  constructor(options: DriverRegistryOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#enableProbeCache = options.enableProbeCache !== false;
    this.#env = options.env;
  }

  clearProbeCache(id?: string): void {
    if (typeof id === 'string') {
      const cleanId = id.trim();
      this.#probeCache.delete(cleanId);
      this.#probeGen.set(cleanId, (this.#probeGen.get(cleanId) ?? 0) + 1);
    } else {
      this.#probeCache.clear();
      for (const k of this.#probeGen.keys()) {
        this.#probeGen.set(k, (this.#probeGen.get(k) ?? 0) + 1);
      }
    }
  }

  register(descriptor: DriverDescriptor): this {
    const id = assertValidDriverId(descriptor.id) as DriverId;
    if (this.#drivers.has(id)) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `重复注册驱动描述符：${id}`);
    }
    const capabilities = getDriverCapabilities(id, descriptor.capabilities);
    this.#drivers.set(
      id,
      Object.freeze({
        ...descriptor,
        id,
        capabilities,
      }),
    );
    return this;
  }

  registerAdapter(adapter: DriverAdapter): this {
    const id = assertValidDriverId(adapter.id);
    if (this.#adapters.has(id)) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `重复注册驱动适配器：${id}`);
    }
    this.#adapters.set(id, adapter);
    this.#probeCache.delete(id);
    if (isCanonicalDriverId(id)) {
      const prev = this.#drivers.get(id);
      const mergedCaps = getDriverCapabilities(id, adapter.capabilities);
      this.#drivers.set(
        id,
        Object.freeze({
          id,
          label: adapter.label,
          transport: adapter.transport === 'stdio' ? 'stdio' : (prev?.transport ?? 'acp'),
          implemented: adapter.implemented,
          capabilities: mergedCaps,
        }),
      );
    }
    return this;
  }

  get(id: DriverId): DriverDescriptor {
    const found = this.#drivers.get(id);
    if (!found) {
      throw new ContractError(ERROR_CODES.DRIVER_UNAVAILABLE, `未注册的驱动：${id}`);
    }
    return found;
  }

  has(id: string): boolean {
    return this.#adapters.has(id) || this.#drivers.has(id as DriverId);
  }

  list(): readonly DriverDescriptor[] {
    return [...this.#drivers.values()];
  }

  getCapabilities(id: string): DriverStaticCapabilities {
    const adapter = this.#adapters.get(id);
    if (adapter) {
      return getDriverCapabilities(id, adapter.capabilities);
    }
    if (isCanonicalDriverId(id)) {
      const desc = this.#drivers.get(id);
      if (desc?.capabilities) return desc.capabilities;
    }
    return getDriverCapabilities(id);
  }

  getAdapter(id: string): DriverAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter || !adapter.implemented) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `驱动 ${id} 不可用或尚未实现。`,
        { reason: 'driver_unavailable', details: { adapter: id } },
      );
    }
    return adapter;
  }

  hasAdapter(id: string): boolean {
    const adapter = this.#adapters.get(id);
    return Boolean(adapter && adapter.implemented);
  }

  listAdapters(): readonly DriverAdapter[] {
    return [...this.#adapters.values()];
  }

  async probe(id: string, options: ProbeOptions = {}): Promise<DriverProbeResult> {
    const cleanId = assertValidDriverId(id);
    const shouldCache = this.#enableProbeCache && CACHED_PROBE_DRIVER_IDS.has(cleanId);
    const effectiveTimeoutMs =
      options.timeoutMs !== undefined
        ? Math.max(1, Math.floor(options.timeoutMs))
        : CACHED_PROBE_DRIVER_IDS.has(cleanId)
          ? resolveDriverProbeTimeoutMs({ env: this.#env })
          : undefined;
    if (shouldCache && options.bypassCache !== true) {
      const cached = this.#probeCache.get(cleanId);
      if (
        cached &&
        this.#now() < cached.expiresAt &&
        !isStaleShortTimeoutFailure(cached, effectiveTimeoutMs)
      ) {
        return cached.result;
      }
    }

    const staticCaps = this.getCapabilities(cleanId);
    const adapter = this.#adapters.get(cleanId);

    if (!adapter) {
      if (this.#drivers.has(cleanId as DriverId)) {
        return {
          id: cleanId,
          available: false,
          reason: 'not_implemented',
          warnings: [],
          capabilities: staticCaps,
        };
      }
      return {
        id: cleanId,
        available: false,
        reason: 'driver_not_found',
        warnings: [],
        capabilities: staticCaps,
      };
    }

    if (!adapter.implemented) {
      return {
        id: cleanId,
        available: false,
        reason: 'not_implemented',
        warnings: [],
        capabilities: staticCaps,
      };
    }

    const gen = (this.#probeGen.get(cleanId) ?? 0) + 1;
    this.#probeGen.set(cleanId, gen);

    const storeCache = (res: DriverProbeResult): DriverProbeResult => {
      if (shouldCache && this.#probeGen.get(cleanId) === gen) {
        const ttl = res.available ? PROBE_CACHE_SUCCESS_TTL_MS : PROBE_CACHE_FAILURE_TTL_MS;
        this.#probeCache.set(cleanId, {
          result: res,
          expiresAt: this.#now() + ttl,
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
        });
      }
      return res;
    };

    if (typeof adapter.probe !== 'function') {
      return storeCache({
        id: cleanId,
        available: true,
        reason: null,
        warnings: [],
        capabilities: staticCaps,
      });
    }

    try {
      const raw = await adapter.probe(
        options.timeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : undefined,
      );
      const intersected = intersectCapabilities(staticCaps, raw.capabilities);
      const warnings = [
        ...(Array.isArray(raw.warnings) ? raw.warnings : []),
        ...intersected.warnings,
      ];
      const available = raw.available === true;
      return storeCache({
        id: cleanId,
        available,
        reason: available ? null : (raw.reason ?? 'probe_unavailable'),
        warnings,
        capabilities: intersected.capabilities,
        ...(typeof raw.exe === 'string' && raw.exe.length > 0 ? { exe: raw.exe } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return storeCache({
        id: cleanId,
        available: false,
        reason: 'probe_error',
        warnings: [message],
        capabilities: staticCaps,
      });
    }
  }

  /** Hermes 目录探测仅在存在已启用 hermes-acp 槽位时执行，预算遵循配置/环境变量/默认值（15000ms）；超时写入失败缓存并作废迟到探测结果。 */
  async probeHermesForCatalog(
    enabledAdapters: readonly string[],
    options: { readonly timeoutMs?: number; readonly bypassCache?: boolean } = {},
  ): Promise<DriverProbeResult | null> {
    if (!enabledAdapters.includes('hermes-acp')) {
      return null;
    }
    const cleanId = 'hermes-acp';
    const budgetMs = resolveDriverProbeTimeoutMs({
      explicitMs: options.timeoutMs,
      env: this.#env,
      fallbackMs: HERMES_CATALOG_PROBE_BUDGET_MS,
    });
    const shouldCache = this.#enableProbeCache && CACHED_PROBE_DRIVER_IDS.has(cleanId);
    if (shouldCache && options.bypassCache !== true) {
      const cached = this.#probeCache.get(cleanId);
      if (
        cached &&
        this.#now() < cached.expiresAt &&
        !isStaleShortTimeoutFailure(cached, budgetMs)
      ) {
        return cached.result;
      }
    }
    const staticCaps = this.getCapabilities(cleanId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const probePromise = this.probe(cleanId, {
        bypassCache: options.bypassCache,
        timeoutMs: budgetMs,
      });
      const activeGen = this.#probeGen.get(cleanId) ?? 0;
      const timeoutPromise = new Promise<DriverProbeResult>((resolve) => {
        timer = setTimeout(() => {
          const timeoutRes: DriverProbeResult = {
            id: cleanId,
            available: false,
            reason: 'ETIMEDOUT',
            warnings: ['hermes_probe_failed'],
            capabilities: staticCaps,
          };
          // 作废在途探测代次防迟到成功覆写，并将超时结果按失败 TTL 入缓存
          if (this.#probeGen.get(cleanId) === activeGen) {
            this.#probeGen.set(cleanId, activeGen + 1);
            if (shouldCache) {
              this.#probeCache.set(cleanId, {
                result: timeoutRes,
                expiresAt: this.#now() + PROBE_CACHE_FAILURE_TTL_MS,
                timeoutMs: budgetMs,
              });
            }
          }
          resolve(timeoutRes);
        }, Math.max(1, Math.floor(budgetMs)));
        timer.unref?.();
      });
      return await Promise.race([probePromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async probeAll(): Promise<Readonly<Record<string, DriverProbeResult>>> {
    const ids = new Set<string>([...this.#drivers.keys(), ...this.#adapters.keys()]);
    const entries = await Promise.all(
      [...ids].sort().map(async (id) => [id, await this.probe(id)] as const),
    );
    return Object.freeze(Object.fromEntries(entries));
  }

  /**
   * 计算静态能力 × 探测结果 × 需求约束的有效能力交集：
   * - 不满足需求返回 ok: false + reason: 'capability_unsupported' + unsatisfied + candidates（仅供报错推荐，严禁自动换档）。
   */
  resolveEffectiveCapabilities(
    id: string,
    options: ResolveEffectiveCapabilitiesOptions = {},
  ): EffectiveCapabilitiesResult {
    const cleanId = assertValidDriverId(id);
    const staticCaps = this.getCapabilities(cleanId);
    const probeResult = options.probeResult ?? options.probeMap?.[cleanId];
    const intersected = intersectCapabilities(staticCaps, probeResult?.capabilities);
    const warnings = [...new Set([...(probeResult?.warnings ?? []), ...intersected.warnings])];

    const findCandidates = (): string[] => {
      const allIds = new Set<string>([...this.#drivers.keys(), ...this.#adapters.keys()]);
      const candidates: string[] = [];
      for (const candidateId of [...allIds].sort()) {
        if (candidateId === cleanId) continue;
        const candProbe = options.probeMap?.[candidateId];
        if (candProbe && !candProbe.available) continue;
        const candStatic = this.getCapabilities(candidateId);
        const candEffective = intersectCapabilities(candStatic, candProbe?.capabilities).capabilities;
        if (checkRequirements(candEffective, options.required).length === 0) {
          candidates.push(candidateId);
        }
      }
      return candidates;
    };

    if (!this.has(cleanId)) {
      const candidates = findCandidates();
      return {
        ok: false,
        reason: 'driver_unavailable',
        capabilities: intersected.capabilities,
        unsatisfied: ['driver_not_found'],
        warnings,
        ...(candidates.length > 0 ? { candidates } : {}),
      };
    }

    if (probeResult && !probeResult.available) {
      const candidates = findCandidates();
      return {
        ok: false,
        reason: 'driver_unavailable',
        capabilities: intersected.capabilities,
        unsatisfied: [probeResult.reason ?? 'driver_unavailable'],
        warnings,
        ...(candidates.length > 0 ? { candidates } : {}),
      };
    }

    const unsatisfied = checkRequirements(intersected.capabilities, options.required);
    if (unsatisfied.length > 0) {
      const candidates = findCandidates();
      return {
        ok: false,
        reason: 'capability_unsupported',
        capabilities: intersected.capabilities,
        unsatisfied,
        warnings,
        ...(candidates.length > 0 ? { candidates } : {}),
      };
    }

    return {
      ok: true,
      capabilities: intersected.capabilities,
      unsatisfied: [],
      warnings,
    };
  }

  async disposeAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const adapter of this.#adapters.values()) {
      if (typeof adapter.dispose === 'function') {
        try {
          await adapter.dispose();
        } catch (err) {
          errors.push(err);
        }
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }
}

export function createDefaultDriverRegistry(
  options?: DefaultDriverRegistryOptions,
): DriverRegistry {
  const registry = new DriverRegistry({
    now: options?.now,
    enableProbeCache: options?.enableProbeCache,
    env: options?.baseEnv,
  })
    .register({
      id: 'agy-acp',
      label: 'Antigravity ACP',
      transport: 'acp',
      implemented: false,
      capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    })
    .register({
      id: 'codex-gpt',
      label: 'Codex Stdio',
      transport: 'stdio',
      implemented: false,
      capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    })
    .register({
      id: 'hermes-acp',
      label: 'Hermes ACP',
      transport: 'acp',
      implemented: false,
      capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],
    });

  if (options?.includeAdapters === true) {
    registry.registerAdapter(
      createAgyAcpDriver({
        baseTempDir: options.baseTempDir,
        baseEnv: options.baseEnv,
        platform: options.platform,
        resolveSourceRun: options.resolveSourceRun,
        ...options.agy,
      }),
    );
    registry.registerAdapter(
      createCodexGptDriver({
        baseEnv: options.baseEnv,
        platform: options.platform,
        resolveSourceRun: options.resolveSourceRun,
        ...options.codex,
      }),
    );
    registry.registerAdapter(
      createHermesAcpDriver({
        baseEnv: options.baseEnv,
        platform: options.platform,
        resolveSourceRun: options.resolveSourceRun,
        ...options.hermes,
      }),
    );
  }

  return registry;
}
