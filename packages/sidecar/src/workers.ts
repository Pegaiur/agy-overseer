// packages/sidecar/src/workers.ts — workers.json v2 异步单飞热读、局部故障隔离回退与目录/冻结快照装配

import fs from 'node:fs/promises';
import {
  BUILTIN_SLOT_IDS,
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  WORKER_DRIVER_META,
  buildWorkerExecutionSnapshot,
  checkDriverCapabilityRequirements,
  createDefaultWorkersConfig,
  listWorkersSortedByPriority,
  narrowDriverCapabilities,
  parseWorkersConfig,
  recommendWorkerAlternatives,
  resolveWorkerSlot,
  type CanonicalDriverId,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type DriverStaticCapabilities,
  type WorkerExecutionSnapshot,
  type WorkerMemoryScope,
  type WorkerSlotSpec,
  type WorkersConfigSnapshot,
} from '@ovsr/protocol';
import type { DriverRegistry } from '@ovsr/drivers';
import { hasReliableInlinePeerCapabilities } from './peer-inline-helpers.ts';

export const MAX_WORKERS_CONFIG_BYTES = 1024 * 1024; // 1 MiB

export type WorkersConfigSource = 'default' | 'file' | 'file_v1' | 'fallback';
export type WorkersConfigStatus = 'ok' | 'degraded' | 'fallback';

export interface WorkersHotLoadResult {
  readonly config: WorkersConfigSnapshot;
  readonly source: WorkersConfigSource;
  readonly status: WorkersConfigStatus;
  readonly workerWarnings: readonly string[];
}

export interface WorkerCatalogEntry {
  readonly id: string;
  readonly builtin: boolean;
  readonly adapter: CanonicalDriverId;
  readonly role: 'acp' | 'gpt' | 'hermes';
  readonly mode: string | null;
  readonly access: 'workspace-write';
  readonly model: string | null;
  readonly effort: string | null;
  readonly label: string;
  readonly purposeHint: string;
  readonly enabled: boolean;
  readonly invalidReason: string | null;
  readonly memoryScope: WorkerMemoryScope;
  readonly inlinePeer: boolean;
  readonly capabilities: WorkerSlotSpec['capabilities'];
  /** 底层驱动是否已注册且探活可用（与槽位启用/配置合法性分离）。 */
  readonly driverAvailable: boolean;
  /** 槽位当前是否可直接派发（enabled && !invalidReason && driverAvailable）。 */
  readonly dispatchable: boolean;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly dispatchBlockedReason: string | null;
}

export interface WorkersCatalogProjection {
  readonly workersRevision: number;
  readonly workersSource: WorkersConfigSource;
  readonly workersStatus: WorkersConfigStatus;
  readonly driverPriority: readonly CanonicalDriverId[];
  readonly probeTimeoutMs?: number;
  readonly workers: readonly WorkerCatalogEntry[];
  readonly workerWarnings: readonly string[];
}

const TOP_LEVEL_FALLBACK_PREFIXES = [
  'workers_config_corrupt:',
  'workers_config_invalid:',
  'v1_rejects_v2_field:',
];

function isTopLevelFallbackWarning(w: string): boolean {
  return TOP_LEVEL_FALLBACK_PREFIXES.some((prefix) => w.startsWith(prefix));
}

function isKnownWorkerSelector(id: string): boolean {
  return (
    (BUILTIN_SLOT_IDS as readonly string[]).includes(id) ||
    id.startsWith('custom-')
  );
}

export function isWorkerSlotSelector(id: string | undefined): id is string {
  return typeof id === 'string' && id.trim().length > 0 && isKnownWorkerSelector(id.trim());
}

/**
 * workers.json v2 按需异步单飞热读器：
 * - 零 mtime/TTL 配置缓存，同轮并发合并单飞，完成后立即释放允许下一次实时重读；
 * - 文件缺失回退默认四槽（revision: 0）；损坏/不可读/非普通文件/超 1 MiB/顶层非法回退上一有效快照或默认并附告警；
 * - v1 仅内存归一化为 v2，绝不写回磁盘。
 */
export class WorkersConfigLoader {
  readonly #configPath?: string;
  #lastValid?: WorkersConfigSnapshot;
  #inFlight: Promise<WorkersHotLoadResult> | null = null;

  constructor(configPath?: string) {
    this.#configPath = configPath;
  }

  get configPath(): string | undefined {
    return this.#configPath;
  }

  /** 按需异步单飞热读，单次调用返回不可变快照供本次请求全程冻结使用。 */
  loadHot(): Promise<WorkersHotLoadResult> {
    if (this.#inFlight) return this.#inFlight;
    const task = this.#readOnce().finally(() => {
      if (this.#inFlight === task) {
        this.#inFlight = null;
      }
    });
    this.#inFlight = task;
    return task;
  }

  #buildFallback(warning: string): WorkersHotLoadResult {
    const base = this.#lastValid ?? createDefaultWorkersConfig();
    const warnings = Object.freeze([...base.workerWarnings, warning]);
    const config: WorkersConfigSnapshot = Object.freeze({
      ...base,
      workerWarnings: warnings,
    });
    return Object.freeze({
      config,
      source: 'fallback',
      status: 'fallback',
      workerWarnings: warnings,
    });
  }

  async #readOnce(): Promise<WorkersHotLoadResult> {
    if (!this.#configPath) {
      const def = createDefaultWorkersConfig();
      return Object.freeze({
        config: def,
        source: 'default',
        status: 'ok',
        workerWarnings: Object.freeze([]),
      });
    }

    let fh: Awaited<ReturnType<typeof fs.open>>;
    try {
      fh = await fs.open(this.#configPath, 'r');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.#lastValid = undefined;
        const def = createDefaultWorkersConfig();
        return Object.freeze({
          config: def,
          source: 'default',
          status: 'ok',
          workerWarnings: Object.freeze([]),
        });
      }
      if (code === 'EISDIR') {
        return this.#buildFallback('workers_config_not_regular_file');
      }
      // Windows 打开目录可能报 EPERM/EACCES，补一次 stat 区分非普通文件与普通权限故障
      if (code === 'EPERM' || code === 'EACCES') {
        try {
          const stProbe = await fs.stat(this.#configPath);
          if (!stProbe.isFile()) {
            return this.#buildFallback('workers_config_not_regular_file');
          }
        } catch {
          // 保持原错误码回退
        }
      }
      return this.#buildFallback(`workers_config_unreadable:${code ?? 'open_failed'}`);
    }

    let rawText: string;
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        return this.#buildFallback('workers_config_not_regular_file');
      }
      if (st.size > MAX_WORKERS_CONFIG_BYTES) {
        return this.#buildFallback(`workers_config_too_large:${st.size}`);
      }
      // 对同一已打开 fd 实施有界读取，彻底消除 stat 与 readFile 间原子替换超限文件的 TOCTOU 竞态
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > MAX_WORKERS_CONFIG_BYTES) {
          return this.#buildFallback(`workers_config_too_large:${total}`);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      rawText = Buffer.concat(chunks, total).toString('utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return this.#buildFallback(`workers_config_unreadable:${code ?? 'read_failed'}`);
    } finally {
      await fh.close().catch(() => {});
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return this.#buildFallback('workers_config_invalid_json');
    }

    const prevWarningsLen = this.#lastValid?.workerWarnings.length ?? 0;
    const parsed = parseWorkersConfig(parsedJson, { previous: this.#lastValid });
    const addedWarnings = parsed.workerWarnings.slice(prevWarningsLen);
    const fellBackTopLevel = addedWarnings.some(isTopLevelFallbackWarning);

    if (fellBackTopLevel) {
      return Object.freeze({
        config: parsed,
        source: 'fallback',
        status: 'fallback',
        workerWarnings: parsed.workerWarnings,
      });
    }

    this.#lastValid = parsed;
    const source: WorkersConfigSource = parsed.normalizedFromV1 ? 'file_v1' : 'file';
    const status: WorkersConfigStatus = parsed.workerWarnings.length > 0 ? 'degraded' : 'ok';
    return Object.freeze({
      config: parsed,
      source,
      status,
      workerWarnings: parsed.workerWarnings,
    });
  }

  /** 装配 projects(includeWorkers:true) 目录视图：按 driverPriority 稳定排序并按配置超时预算按需探测驱动。 */
  async buildCatalogProjection(drivers: DriverRegistryPort): Promise<WorkersCatalogProjection> {
    const loaded = await this.loadHot();
    const sorted = listWorkersSortedByPriority(loaded.config);
    const enabledAdapters = [
      ...new Set(sorted.filter((w) => w.enabled && !w.invalidReason).map((w) => w.adapter)),
    ];
    const probeMap = await probeCanonicalDrivers(drivers, enabledAdapters, {
      catalogMode: true,
      timeoutMs: loaded.config.probeTimeoutMs ?? undefined,
    });

    const workers: WorkerCatalogEntry[] = sorted.map((w) => {
      const hasAdapter = drivers.hasAdapter(w.adapter);
      const probe = probeMap[w.adapter];
      const eff =
        hasAdapter && typeof drivers.resolveEffectiveCapabilities === 'function'
          ? drivers.resolveEffectiveCapabilities(w.adapter, probe ? { probeResult: probe } : {})
          : null;
      const baseCaps = eff?.capabilities ?? narrowDriverCapabilities(w.capabilities, probe?.capabilities);
      const effectiveInlinePeer = w.inlinePeer && hasReliableInlinePeerCapabilities(baseCaps);
      const effectiveCaps: DriverStaticCapabilities = Object.freeze({
        ...baseCaps,
        inlinePeer: effectiveInlinePeer,
      });
      const driverAvailable =
        hasAdapter &&
        (probe ? probe.available : true) &&
        (eff ? eff.reason !== 'driver_unavailable' : true);
      const unavailableReason = !hasAdapter
        ? 'driver_not_registered'
        : probe && !probe.available
          ? (probe.reason ?? 'driver_unavailable')
          : eff && eff.reason === 'driver_unavailable'
            ? (eff.unsatisfied[0] ?? 'driver_unavailable')
            : null;
      const invalidReason = w.invalidReason ?? null;
      const isExplicitlyDisabled = w.explicitlyDisabled === true || (!w.enabled && !invalidReason);
      const dispatchable = w.enabled && !invalidReason && driverAvailable;
      const dispatchBlockedReason = isExplicitlyDisabled
        ? 'worker_disabled'
        : invalidReason
          ? 'worker_config_invalid'
          : !driverAvailable
            ? unavailableReason
            : null;
      return {
        id: w.id,
        builtin: w.builtin,
        adapter: w.adapter,
        role: w.role,
        mode: w.mode,
        access: w.access,
        model: w.model,
        effort: w.effort,
        label: w.label,
        purposeHint: w.purposeHint,
        enabled: w.enabled,
        invalidReason,
        memoryScope: w.memoryScope,
        inlinePeer: effectiveInlinePeer,
        capabilities: effectiveCaps,
        driverAvailable,
        dispatchable,
        available: driverAvailable,
        unavailableReason,
        dispatchBlockedReason,
      };
    });

    return {
      workersRevision: loaded.config.revision,
      workersSource: loaded.source,
      workersStatus: loaded.status,
      driverPriority: loaded.config.driverPriority,
      ...(loaded.config.probeTimeoutMs !== null ? { probeTimeoutMs: loaded.config.probeTimeoutMs } : {}),
      workers,
      workerWarnings: loaded.workerWarnings,
    };
  }
}

function buildFallbackCapabilities(id: string): DriverStaticCapabilities {
  const canonicalMeta = WORKER_DRIVER_META[id as CanonicalDriverId];
  if (canonicalMeta) return canonicalMeta.capabilities;
  return Object.freeze({
    adapter: id, role: 'acp', stop: 'process', inlinePeer: false, resumeSession: false,
    supportsImages: false, supportsWorktree: false, memoryIsolation: 'none', defaultMemoryScope: null,
  });
}

function buildUnregisteredProbeResult(id: string, drivers: DriverRegistryPort): DriverProbeResult {
  const fullReg = drivers as Partial<DriverRegistry>;
  return {
    id, available: false, reason: 'driver_not_registered', warnings: [],
    capabilities: fullReg.getCapabilities ? fullReg.getCapabilities(id) : buildFallbackCapabilities(id),
  };
}

function hasAnyRequiredCapability(
  req?: DriverCapabilitiesRequirement,
): req is DriverCapabilitiesRequirement {
  return Boolean(
    req &&
      (req.supportsImages === true ||
        req.supportsWorktree === true ||
        req.resumeSession === true ||
        req.inlinePeer === true ||
        req.stop !== undefined ||
        req.memoryIsolation !== undefined),
  );
}

async function probeAdapterWithCache(
  adapter: string,
  drivers: DriverRegistryPort,
  probeCache: Map<string, DriverProbeResult | undefined> | undefined,
  probeOpts?: { readonly timeoutMs?: number },
  knownProbes?: Readonly<Record<string, DriverProbeResult>>,
): Promise<DriverProbeResult | undefined> {
  if (probeCache && probeCache.has(adapter)) return probeCache.get(adapter);
  if (knownProbes && Object.prototype.hasOwnProperty.call(knownProbes, adapter)) {
    const known = knownProbes[adapter];
    probeCache?.set(adapter, known);
    return known;
  }
  if (typeof drivers.probe !== 'function') return undefined;
  const probed = await drivers.probe(adapter, probeOpts);
  probeCache?.set(adapter, probed);
  return probed;
}

export async function probeCanonicalDrivers(
  drivers: DriverRegistryPort,
  enabledAdapters: readonly string[],
  options: { readonly catalogMode?: boolean; readonly timeoutMs?: number } = {},
): Promise<Readonly<Record<string, DriverProbeResult>>> {
  const fullReg = drivers as Partial<DriverRegistry>;
  const results: Record<string, DriverProbeResult> = {};
  const probeOpts = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
  await Promise.all(
    CANONICAL_DRIVER_IDS.map(async (id) => {
      if (!drivers.hasAdapter(id)) {
        results[id] = buildUnregisteredProbeResult(id, drivers);
        return;
      }
      if (id === 'hermes-acp' && options.catalogMode) {
        if (typeof fullReg.probeHermesForCatalog === 'function') {
          const hermesProbe = await fullReg.probeHermesForCatalog(enabledAdapters, probeOpts);
          if (hermesProbe) results[id] = hermesProbe;
          return;
        }
        if (!enabledAdapters.includes('hermes-acp')) return;
      }
      if (typeof drivers.probe === 'function') {
        results[id] = await drivers.probe(id, probeOpts);
      }
    }),
  );
  return results;
}

export interface ComputeWorkerAlternativesOptions {
  readonly requiredCapabilities?: DriverCapabilitiesRequirement;
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
  readonly knownProbes?: Readonly<Record<string, DriverProbeResult>>;
}

function isComputeAlternativesOptions(
  value: ComputeWorkerAlternativesOptions | Readonly<Record<string, DriverProbeResult>> | undefined,
): value is ComputeWorkerAlternativesOptions {
  if (!value || typeof value !== 'object') return false;
  if ('requiredCapabilities' in value || 'probeCache' in value || 'knownProbes' in value) {
    return true;
  }
  return Object.keys(value).length === 0;
}

/**
 * 计算按 driverPriority 稳定排序且满足能力交集的可用替代 Worker 列表（严禁自动换驱动，仅作报错推荐）：
 * 1. 静态预剪枝：仅保留已启用、非排除、已注册适配器且静态能力（含槽位 inlinePeer）满足需求的候选；
 * 2. 按需补探：仅对未命中 probeCache/knownProbes 的候选驱动调用 probe(id, timeoutOpts) 并回写原始缓存；
 * 3. 实探交集过滤：结合有效能力交集与槽位设置输出最终 alternatives。
 */
export async function computeAvailableWorkerAlternatives(
  config: WorkersConfigSnapshot,
  excludeWorkerId: string,
  drivers: DriverRegistryPort,
  optionsOrKnownProbes?: ComputeWorkerAlternativesOptions | Readonly<Record<string, DriverProbeResult>>,
): Promise<readonly string[]> {
  const opts: ComputeWorkerAlternativesOptions =
    optionsOrKnownProbes === undefined
      ? {}
      : isComputeAlternativesOptions(optionsOrKnownProbes)
        ? optionsOrKnownProbes
        : { knownProbes: optionsOrKnownProbes };
  const required = hasAnyRequiredCapability(opts.requiredCapabilities)
    ? opts.requiredCapabilities
    : undefined;

  const sorted = listWorkersSortedByPriority(config);
  const staticCandidates = sorted.filter((w) => {
    if (w.id === excludeWorkerId || !w.enabled || Boolean(w.invalidReason) || !drivers.hasAdapter(w.adapter)) {
      return false;
    }
    if (!required) return true;
    if (required.inlinePeer === true && w.inlinePeer !== true) return false;
    return checkDriverCapabilityRequirements(w.capabilities, required).length === 0;
  });
  const candidateAdapters = [...new Set(staticCandidates.map((w) => w.adapter))];
  if (candidateAdapters.length === 0) return [];

  const probeOpts = config.probeTimeoutMs !== null ? { timeoutMs: config.probeTimeoutMs } : undefined;
  const resolvedProbes = new Map<string, DriverProbeResult | undefined>();
  await Promise.all(
    candidateAdapters.map(async (id) => {
      const probed = await probeAdapterWithCache(id, drivers, opts.probeCache, probeOpts, opts.knownProbes);
      resolvedProbes.set(id, probed);
    }),
  );

  const candidateSet = new Set<string>(candidateAdapters);
  const availability: Record<string, boolean> = {};
  const driverCapabilities: Record<string, Partial<DriverStaticCapabilities> | undefined> = {};
  for (const id of new Set<string>([...CANONICAL_DRIVER_IDS, ...sorted.map((w) => w.adapter)])) {
    if (!candidateSet.has(id) || !drivers.hasAdapter(id)) {
      availability[id] = false;
      continue;
    }
    const probeResult = resolvedProbes.get(id);
    if (probeResult && !probeResult.available) {
      availability[id] = false;
      continue;
    }
    if (typeof drivers.resolveEffectiveCapabilities === 'function') {
      const eff = drivers.resolveEffectiveCapabilities(id, {
        ...(probeResult ? { probeResult } : {}),
        ...(required ? { required } : {}),
      });
      availability[id] = eff.ok;
      driverCapabilities[id] = eff.capabilities;
    } else {
      availability[id] = true;
      if (probeResult?.capabilities) driverCapabilities[id] = probeResult.capabilities;
    }
  }

  return recommendWorkerAlternatives(
    config,
    excludeWorkerId,
    availability,
    required ? { requiredCapabilities: required, driverCapabilities } : { driverCapabilities },
  );
}

/** 对非槽位报错路径中的候选驱动按需补探入 probeCache，并以完整 probeMap 过滤 candidates 与 alternatives 对齐（按 driverPriority 稳定排序）。 */
async function resolveAlignedCandidateDrivers(params: {
  readonly adapter: string;
  readonly drivers: DriverRegistryPort;
  readonly driverPriority?: readonly string[];
  readonly initialCandidates?: readonly string[];
  readonly required?: DriverCapabilitiesRequirement;
  readonly probeCache: Map<string, DriverProbeResult | undefined>;
  readonly probeOpts?: { readonly timeoutMs?: number };
  readonly targetProbeResult?: DriverProbeResult;
}): Promise<readonly string[]> {
  const { adapter, drivers, driverPriority, initialCandidates, required, probeCache, probeOpts, targetProbeResult } = params;
  if (typeof drivers.resolveEffectiveCapabilities !== 'function') return [];

  const targetProbeArg =
    targetProbeResult !== undefined
      ? { probeResult: targetProbeResult }
      : !drivers.hasAdapter(adapter)
        ? { probeResult: buildUnregisteredProbeResult(adapter, drivers) }
        : {};
  const seedCandidates =
    initialCandidates ??
    drivers.resolveEffectiveCapabilities(adapter, { ...targetProbeArg, ...(required ? { required } : {}) })
      .candidates ??
    [];
  if (seedCandidates.length === 0) return [];

  const probeMap: Record<string, DriverProbeResult> = {};
  if (targetProbeResult) probeMap[adapter] = targetProbeResult;
  else if (!drivers.hasAdapter(adapter)) probeMap[adapter] = buildUnregisteredProbeResult(adapter, drivers);

  await Promise.all(
    seedCandidates.map(async (candId) => {
      if (!drivers.hasAdapter(candId)) {
        probeMap[candId] = buildUnregisteredProbeResult(candId, drivers);
        return;
      }
      const candProbe = await probeAdapterWithCache(candId, drivers, probeCache, probeOpts);
      if (candProbe) probeMap[candId] = candProbe;
    }),
  );

  const refined = drivers.resolveEffectiveCapabilities(adapter, {
    ...targetProbeArg,
    probeMap,
    ...(required ? { required } : {}),
  });
  const filtered = (refined.candidates ?? []).filter((candId) => {
    if (!drivers.hasAdapter(candId)) return false;
    const cp = probeMap[candId];
    if (cp && !cp.available) return false;
    if (cp && required && checkDriverCapabilityRequirements(cp.capabilities, required).length > 0) {
      return false;
    }
    return true;
  });
  if (!driverPriority || driverPriority.length === 0 || filtered.length <= 1) {
    return filtered;
  }
  const rankOf = (id: string): number => {
    const idx = driverPriority.indexOf(id);
    return idx >= 0 ? idx : driverPriority.length;
  };
  return filtered
    .map((id, idx) => ({ id, idx, rank: rankOf(id) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((item) => item.id);
}

/**
 * 统一收拢单发与多成员非槽位（直传 adapter）的驱动注册、实时探活与能力交集校验：
 * - 共享调用级原始 probeCache 并透传 config.probeTimeoutMs；
 * - 报错时同步对齐 candidates（驱动 ID）与 alternatives（槽位 ID）实探过滤口径，严禁自动换驱动。
 */
export async function assertDirectAdapterCapabilitiesAndThrow(params: {
  readonly config: WorkersConfigSnapshot;
  readonly drivers: DriverRegistryPort;
  readonly adapter: string;
  readonly excludeWorkerId?: string;
  readonly memberId?: string;
  readonly requiredCapabilities?: DriverCapabilitiesRequirement;
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
}): Promise<void> {
  const { config, drivers, adapter } = params;
  const required = hasAnyRequiredCapability(params.requiredCapabilities)
    ? params.requiredCapabilities
    : undefined;
  const probeCache = params.probeCache ?? new Map<string, DriverProbeResult | undefined>();
  const probeOpts = config.probeTimeoutMs !== null ? { timeoutMs: config.probeTimeoutMs } : undefined;
  const excludeWorkerId = params.excludeWorkerId ?? '';
  const cleanMemberId =
    typeof params.memberId === 'string' && params.memberId.trim().length > 0
      ? params.memberId.trim()
      : undefined;
  const memberPrefix = cleanMemberId ? `成员 ${cleanMemberId} ` : '';
  const memberDetails = cleanMemberId ? { memberId: cleanMemberId } : {};
  const altOpts = { ...(required ? { requiredCapabilities: required } : {}), probeCache };

  if (!drivers.hasAdapter(adapter)) {
    const alternatives = await computeAvailableWorkerAlternatives(config, excludeWorkerId, drivers, altOpts);
    const candidates = await resolveAlignedCandidateDrivers({
      adapter, drivers, driverPriority: config.driverPriority, required, probeCache, probeOpts,
    });
    const message = cleanMemberId
      ? `成员 ${cleanMemberId} 驱动 ${adapter} 不可用。`
      : `驱动 ${adapter} 尚未就绪或未注册。`;
    throw new ContractError(ERROR_CODES.DRIVER_UNAVAILABLE, message, {
      reason: 'driver_unavailable',
      details: {
        adapter, ...memberDetails,
        ...(candidates.length > 0 ? { candidates } : {}),
        ...(alternatives.length > 0 ? { alternatives } : {}),
      },
    });
  }

  const probeResult = await probeAdapterWithCache(adapter, drivers, probeCache, probeOpts);

  if (typeof drivers.resolveEffectiveCapabilities === 'function') {
    const eff = drivers.resolveEffectiveCapabilities(adapter, {
      ...(probeResult ? { probeResult } : {}),
      ...(required ? { required } : {}),
    });
    if (eff.ok) return;
    const alternatives = await computeAvailableWorkerAlternatives(config, excludeWorkerId, drivers, altOpts);
    const candidates = await resolveAlignedCandidateDrivers({
      adapter, drivers, driverPriority: config.driverPriority, initialCandidates: eff.candidates,
      required, probeCache, probeOpts, targetProbeResult: probeResult,
    });
    const details = {
      adapter, ...memberDetails, unsatisfied: eff.unsatisfied, warnings: eff.warnings,
      ...(candidates.length > 0 ? { candidates } : {}),
      ...(alternatives.length > 0 ? { alternatives } : {}),
    };
    if (eff.reason === 'driver_unavailable') {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `${memberPrefix}驱动 ${adapter} 实时探测不可用：${probeResult?.reason ?? eff.unsatisfied.join(', ')}`,
        { reason: probeResult?.reason ?? 'driver_unavailable', details },
      );
    }
    const capMsg = cleanMemberId
      ? `成员 ${cleanMemberId} 驱动 ${adapter} 不满足能力要求：${eff.unsatisfied.join(', ')}`
      : `驱动 ${adapter} 不满足派发能力要求：${eff.unsatisfied.join(', ')}`;
    throw new ContractError(ERROR_CODES.UNSUPPORTED, capMsg, {
      reason: eff.reason ?? 'capability_unsupported',
      details,
    });
  }

  if (probeResult && !probeResult.available) {
    const alternatives = await computeAvailableWorkerAlternatives(config, excludeWorkerId, drivers, altOpts);
    throw new ContractError(
      ERROR_CODES.DRIVER_UNAVAILABLE,
      `${memberPrefix}驱动 ${adapter} 实时探测不可用：${probeResult.reason ?? 'driver_unavailable'}`,
      {
        reason: probeResult.reason ?? 'driver_unavailable',
        details: {
          adapter, ...memberDetails, warnings: probeResult.warnings,
          ...(alternatives.length > 0 ? { alternatives } : {}),
        },
      },
    );
  }

  if (required && probeResult?.capabilities) {
    const unsatisfied = checkDriverCapabilityRequirements(probeResult.capabilities, required);
    if (unsatisfied.length > 0) {
      const alternatives = await computeAvailableWorkerAlternatives(config, excludeWorkerId, drivers, altOpts);
      const capMsg = cleanMemberId
        ? `成员 ${cleanMemberId} 驱动 ${adapter} 不满足能力要求：${unsatisfied.join(', ')}`
        : `驱动 ${adapter} 不满足派发能力要求：${unsatisfied.join(', ')}`;
      throw new ContractError(ERROR_CODES.UNSUPPORTED, capMsg, {
        reason: 'capability_unsupported',
        details: {
          adapter, ...memberDetails, unsatisfied, warnings: probeResult.warnings,
          ...(alternatives.length > 0 ? { alternatives } : {}),
        },
      });
    }
  }
}

/**
 * 解析指定 workerId/profile 并构建冻结执行快照（snapshotVersion: 1）：
 * - 已禁用槽位优先报 INVALID_INPUT/worker_disabled；
 * - 缺失 custom-* 报 INVALID_INPUT/worker_preset_missing；
 * - 驱动不可用或能力失配报 UNSUPPORTED 并附按 driverPriority 稳定排序且满足能力交集的 alternatives（严禁自动降档换驱动）。
 */
export async function resolveWorkerAndBuildSnapshot(params: {
  readonly loaded: WorkersHotLoadResult;
  readonly workerId: string;
  readonly drivers: DriverRegistryPort;
  readonly memberId?: string;
  readonly overrides?: {
    readonly model?: string | null;
    readonly thoughtLevel?: string | null;
    readonly mode?: string | null;
    readonly memoryScope?: WorkerMemoryScope;
    readonly inlinePeer?: boolean;
  };
  readonly requiredCapabilities?: DriverCapabilitiesRequirement;
  /** 可选调用级探测缓存：多成员 start 共享单次 probe 结果，避免同适配器双倍探测。 */
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
}): Promise<{ readonly slot: WorkerSlotSpec; readonly executionSnapshot: WorkerExecutionSnapshot }> {
  const { loaded, workerId, drivers, memberId, overrides, requiredCapabilities, probeCache } = params;
  // 先查槽位存在性与禁用状态（已禁用优先报 INVALID_INPUT/worker_disabled，缺失 custom-* 报 worker_preset_missing）
  const slot = resolveWorkerSlot(loaded.config, workerId);

  const hasAdapter = drivers.hasAdapter(slot.adapter);
  const probeOpts = loaded.config.probeTimeoutMs !== null ? { timeoutMs: loaded.config.probeTimeoutMs } : undefined;
  const effectiveProbeCache = probeCache ?? new Map<string, DriverProbeResult | undefined>();
  const probeResult = hasAdapter
    ? await probeAdapterWithCache(slot.adapter, drivers, effectiveProbeCache, probeOpts)
    : undefined;
  const required = hasAnyRequiredCapability(requiredCapabilities) ? requiredCapabilities : undefined;
  const effective = drivers.resolveEffectiveCapabilities
    ? drivers.resolveEffectiveCapabilities(slot.adapter, {
        ...(probeResult ? { probeResult } : {}),
        ...(required ? { required } : {}),
      })
    : null;

  const isDriverUnavailable =
    !hasAdapter ||
    (probeResult !== undefined && !probeResult.available) ||
    (effective !== null && !effective.ok && effective.reason === 'driver_unavailable');
  const slotInlinePeerUnsatisfied = required?.inlinePeer === true && slot.inlinePeer !== true;
  const fallbackUnsatisfied =
    !effective && required
      ? checkDriverCapabilityRequirements(
          narrowDriverCapabilities(slot.capabilities, probeResult?.capabilities),
          required,
        )
      : [];
  const mergedUnsatisfied = [
    ...new Set([
      ...(effective?.unsatisfied ?? []),
      ...fallbackUnsatisfied,
      ...(slotInlinePeerUnsatisfied ? ['inlinePeer'] : []),
    ]),
  ];
  const isCapabilityUnsupported =
    !isDriverUnavailable &&
    ((effective !== null && !effective.ok) || fallbackUnsatisfied.length > 0 || slotInlinePeerUnsatisfied);

  if (isDriverUnavailable || isCapabilityUnsupported) {
    const alternatives = await computeAvailableWorkerAlternatives(loaded.config, slot.id, drivers, {
      ...(required ? { requiredCapabilities: required } : {}),
      probeCache: effectiveProbeCache,
    });
    const cleanMemberId =
      typeof memberId === 'string' && memberId.trim().length > 0 ? memberId.trim() : undefined;
    const prefix = cleanMemberId ? `成员 ${cleanMemberId} 的 ` : '';
    const details = {
      workerId: slot.id,
      adapter: slot.adapter,
      alternatives,
      ...(mergedUnsatisfied.length > 0 ? { unsatisfied: mergedUnsatisfied } : {}),
      ...(effective?.warnings?.length ? { warnings: effective.warnings } : {}),
      ...(probeResult?.warnings?.length ? { probeWarnings: probeResult.warnings } : {}),
    };

    if (isDriverUnavailable) {
      const reason = !hasAdapter
        ? 'driver_not_registered'
        : probeResult && !probeResult.available
          ? (probeResult.reason ?? 'driver_unavailable')
          : (effective?.reason ?? 'driver_unavailable');
      const unavailReason = !hasAdapter
        ? 'driver_not_registered'
        : probeResult && !probeResult.available
          ? (probeResult.reason ?? 'driver_unavailable')
          : (effective?.unsatisfied?.[0] ?? effective?.reason ?? 'driver_unavailable');
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `${prefix}Worker ${slot.id}（驱动 ${slot.adapter}）当前不可用：${unavailReason}`,
        { reason, details },
      );
    }

    const reason = effective?.reason ?? 'capability_unsupported';
    const unsatisfiedList = mergedUnsatisfied.length > 0 ? mergedUnsatisfied.join(', ') : reason;
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `${prefix}Worker ${slot.id}（驱动 ${slot.adapter}）不满足能力要求（缺失：${unsatisfiedList}）`,
      { reason, details },
    );
  }

  const executionSnapshot = buildWorkerExecutionSnapshot(slot, loaded.config.revision, overrides);
  return { slot, executionSnapshot };
}
