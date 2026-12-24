// packages/sidecar/src/workers.ts — workers.json v2 异步单飞热读、局部故障隔离回退与目录/冻结快照装配

import fs from 'node:fs/promises';
import {
  BUILTIN_SLOT_IDS,
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  buildWorkerExecutionSnapshot,
  createDefaultWorkersConfig,
  listWorkersSortedByPriority,
  parseWorkersConfig,
  recommendWorkerAlternatives,
  resolveWorkerSlot,
  type CanonicalDriverId,
  type DriverProbeResult,
  type DriverRegistryPort,
  type WorkerExecutionSnapshot,
  type WorkerMemoryScope,
  type WorkerSlotSpec,
  type WorkersConfigSnapshot,
} from '@ovsr/protocol';
import type { DriverRegistry } from '@ovsr/drivers';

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
  readonly mode: 'auto' | null;
  readonly access: 'workspace-write';
  readonly model: string | null;
  readonly effort: string | null;
  readonly label: string;
  readonly purposeHint: string;
  readonly enabled: boolean;
  readonly memoryScope: WorkerMemoryScope;
  readonly inlinePeer: boolean;
  readonly capabilities: WorkerSlotSpec['capabilities'];
  readonly available: boolean;
  readonly unavailableReason: string | null;
}

export interface WorkersCatalogProjection {
  readonly workersRevision: number;
  readonly workersSource: WorkersConfigSource;
  readonly workersStatus: WorkersConfigStatus;
  readonly driverPriority: readonly CanonicalDriverId[];
  readonly probeTimeoutMs?: number;
  readonly workers: readonly WorkerCatalogEntry[];
  readonly workerWarnings?: readonly string[];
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
    const enabledAdapters = [...new Set(sorted.filter((w) => w.enabled).map((w) => w.adapter))];
    const probeMap = await probeCanonicalDrivers(drivers, enabledAdapters, {
      catalogMode: true,
      timeoutMs: loaded.config.probeTimeoutMs ?? undefined,
    });

    const workers: WorkerCatalogEntry[] = sorted.map((w) => {
      const hasAdapter = drivers.hasAdapter(w.adapter);
      const probe = probeMap[w.adapter];
      const available = hasAdapter && (probe ? probe.available : true);
      const unavailableReason = !hasAdapter
        ? 'driver_not_registered'
        : probe && !probe.available
          ? (probe.reason ?? 'driver_unavailable')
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
        memoryScope: w.memoryScope,
        inlinePeer: w.inlinePeer,
        capabilities: w.capabilities,
        available,
        unavailableReason,
      };
    });

    return {
      workersRevision: loaded.config.revision,
      workersSource: loaded.source,
      workersStatus: loaded.status,
      driverPriority: loaded.config.driverPriority,
      ...(loaded.config.probeTimeoutMs !== null ? { probeTimeoutMs: loaded.config.probeTimeoutMs } : {}),
      workers,
      ...(loaded.workerWarnings.length > 0 ? { workerWarnings: loaded.workerWarnings } : {}),
    };
  }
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
        results[id] = {
          id,
          available: false,
          reason: 'driver_not_registered',
          warnings: [],
          capabilities: fullReg.getCapabilities ? fullReg.getCapabilities(id) : {
            adapter: id,
            role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
            stop: id === 'codex-gpt' ? 'external' : id === 'hermes-acp' ? 'protocol' : 'process',
            inlinePeer: id !== 'codex-gpt',
            resumeSession: true,
            supportsImages: id === 'agy-acp',
            supportsWorktree: true,
            memoryIsolation: id === 'hermes-acp' ? 'session_rules' : 'none',
            defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
          },
        };
        return;
      }
      if (id === 'hermes-acp' && options.catalogMode) {
        if (typeof fullReg.probeHermesForCatalog === 'function') {
          const hermesProbe = await fullReg.probeHermesForCatalog(enabledAdapters, probeOpts);
          if (hermesProbe) {
            results[id] = hermesProbe;
          }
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

/** 计算按 driverPriority 稳定排序的可用替代 Worker 列表（严禁自动换驱动，仅作报错推荐）。 */
export async function computeAvailableWorkerAlternatives(
  config: WorkersConfigSnapshot,
  excludeWorkerId: string,
  drivers: DriverRegistryPort,
  knownProbes?: Readonly<Record<string, DriverProbeResult>>,
): Promise<readonly string[]> {
  const sorted = listWorkersSortedByPriority(config);
  const enabledAdapters = [...new Set(sorted.filter((w) => w.enabled).map((w) => w.adapter))];
  const probeMap =
    knownProbes ??
    (await probeCanonicalDrivers(drivers, enabledAdapters, {
      timeoutMs: config.probeTimeoutMs ?? undefined,
    }));
  const availability: Record<string, boolean> = {};
  for (const id of CANONICAL_DRIVER_IDS) {
    const p = probeMap[id];
    availability[id] = drivers.hasAdapter(id) && (p ? p.available : true);
  }
  return recommendWorkerAlternatives(config, excludeWorkerId, availability);
}

/**
 * 解析指定 workerId/profile 并构建冻结执行快照（snapshotVersion: 1）：
 * - 已禁用槽位优先报 INVALID_INPUT/worker_disabled；
 * - 缺失 custom-* 报 INVALID_INPUT/worker_preset_missing；
 * - 驱动不可用报 UNSUPPORTED 并附按 driverPriority 稳定排序的可用 alternatives（严禁自动降档换驱动）。
 */
export async function resolveWorkerAndBuildSnapshot(params: {
  readonly loaded: WorkersHotLoadResult;
  readonly workerId: string;
  readonly drivers: DriverRegistryPort;
  readonly overrides?: {
    readonly model?: string | null;
    readonly thoughtLevel?: string | null;
    readonly memoryScope?: WorkerMemoryScope;
    readonly inlinePeer?: boolean;
  };
  readonly requiredCapabilities?: {
    readonly supportsImages?: boolean;
    readonly supportsWorktree?: boolean;
    readonly resumeSession?: boolean;
  };
  /** 可选调用级探测缓存：多成员 start 共享单次 probe 结果，避免同适配器双倍探测。 */
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
}): Promise<{
  readonly slot: WorkerSlotSpec;
  readonly executionSnapshot: WorkerExecutionSnapshot;
}> {
  const { loaded, workerId, drivers, overrides, requiredCapabilities, probeCache } = params;
  // 先查槽位存在性与禁用状态（已禁用优先报 INVALID_INPUT/worker_disabled，缺失 custom-* 报 worker_preset_missing）
  const slot = resolveWorkerSlot(loaded.config, workerId);

  const hasAdapter = drivers.hasAdapter(slot.adapter);
  const configuredTimeoutMs = loaded.config.probeTimeoutMs ?? undefined;
  let probeResult: DriverProbeResult | undefined;
  if (hasAdapter && drivers.probe) {
    if (probeCache && probeCache.has(slot.adapter)) {
      probeResult = probeCache.get(slot.adapter);
    } else {
      probeResult = await drivers.probe(
        slot.adapter,
        configuredTimeoutMs !== undefined ? { timeoutMs: configuredTimeoutMs } : undefined,
      );
      probeCache?.set(slot.adapter, probeResult);
    }
  }
  const effective = drivers.resolveEffectiveCapabilities
    ? drivers.resolveEffectiveCapabilities(slot.adapter, {
        ...(probeResult ? { probeResult } : {}),
        ...(requiredCapabilities && Object.keys(requiredCapabilities).length > 0
          ? { required: requiredCapabilities }
          : {}),
      })
    : null;

  if (!hasAdapter || (probeResult && !probeResult.available) || (effective && !effective.ok)) {
    const alternatives = await computeAvailableWorkerAlternatives(
      loaded.config,
      slot.id,
      drivers,
    );
    const reason = !hasAdapter
      ? 'driver_not_registered'
      : probeResult && !probeResult.available
        ? (probeResult.reason ?? 'driver_unavailable')
        : (effective?.reason ?? 'capability_unsupported');
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `Worker ${slot.id}（驱动 ${slot.adapter}）当前不可用或不满足能力要求：${reason}`,
      {
        reason,
        details: {
          workerId: slot.id,
          adapter: slot.adapter,
          alternatives,
          ...(effective?.unsatisfied?.length ? { unsatisfied: effective.unsatisfied } : {}),
          ...(effective?.warnings?.length ? { warnings: effective.warnings } : {}),
          ...(probeResult?.warnings?.length ? { probeWarnings: probeResult.warnings } : {}),
        },
      },
    );
  }

  const executionSnapshot = buildWorkerExecutionSnapshot(slot, loaded.config.revision, overrides);
  return { slot, executionSnapshot };
}
