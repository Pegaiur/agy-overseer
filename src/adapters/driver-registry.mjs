// 统一能力驱动注册表：平级管理 agy-acp、codex-gpt、hermes-acp，按静态声明 × 实时探测 × 本次请求求有效能力交集（绝不静默降级）。
import { getDriverCapabilities } from '../shared/workers.mjs';
import { resolveAgyExe } from '../platform/agy-exe.mjs';
import { probeCodexExe } from '../platform/codex-exe.mjs';
import { probeHermesExe } from '../platform/hermes-exe.mjs';
import { createAgyAcp } from './agy-acp.mjs';
import { createCodexGpt } from './codex-gpt.mjs';
import { createHermesAcp } from './hermes-acp.mjs';

function normalizeProbeOutput(driverId, raw, fallbackCaps) {
  const available = Boolean(raw?.available);
  const warnings = Array.isArray(raw?.warnings)
    ? [...new Set(raw.warnings.filter((w) => typeof w === 'string' && w.trim()))]
    : [];
  const caps = raw?.capabilities && typeof raw.capabilities === 'object'
    ? Object.freeze({ ...(fallbackCaps || {}), ...raw.capabilities })
    : (fallbackCaps ? Object.freeze({ ...fallbackCaps }) : null);
  return Object.freeze({
    id: driverId,
    available,
    reason: raw?.reason ?? (available ? null : 'unavailable'),
    warnings: Object.freeze(warnings),
    capabilities: caps,
    ...(raw?.exe !== undefined ? { exe: raw.exe } : {}),
  });
}

function wrapAgyDriver({ agyAcp = null, worktrees = null, resolveExe = resolveAgyExe } = {}) {
  const caps = getDriverCapabilities('agy-acp');
  const instance = agyAcp || (worktrees ? createAgyAcp({ worktrees, resolveExe }) : null);
  return {
    id: 'agy-acp',
    capabilities: caps,
    async probe() {
      let timedOut = false;
      let aborted = false;
      const exe = await Promise.resolve().then(() =>
        resolveExe({
          throwOnMissing: false,
          onTimeout: (info) => {
            if (info?.aborted) aborted = true;
            else timedOut = true;
          },
        }),
      );
      if (!exe) {
        if (timedOut || aborted) {
          return {
            id: 'agy-acp',
            available: false,
            exe: null,
            reason: timedOut ? 'ETIMEDOUT' : 'ABORTED',
            warnings: ['agy_probe_failed'],
            capabilities: caps,
          };
        }
        return {
          id: 'agy-acp',
          available: false,
          exe: null,
          reason: 'executable_not_found',
          warnings: ['agy_not_installed'],
          capabilities: caps,
        };
      }
      return {
        id: 'agy-acp',
        available: true,
        exe,
        reason: null,
        warnings: [],
        capabilities: caps,
      };
    },
    start(spec, ctx) {
      if (!instance) {
        throw new Error('[driver-registry] agy-acp 未绑定 worktrees/实例，无法启动。');
      }
      return instance.start(spec, ctx);
    },
  };
}

function wrapCodexDriver({ codexGpt = null, probeExe = probeCodexExe } = {}) {
  const caps = getDriverCapabilities('codex-gpt');
  const instance = codexGpt || createCodexGpt();
  return {
    id: 'codex-gpt',
    capabilities: caps,
    async probe() {
      const res = await Promise.resolve().then(() => probeExe());
      if (!res?.exe) {
        const reason = res?.timedOut
          ? 'probe_timeout'
          : res?.indeterminate
            ? 'probe_failed'
            : 'executable_not_found';
        const warning = res?.timedOut
          ? 'codex_probe_timeout'
          : res?.indeterminate
            ? 'codex_probe_failed'
            : 'codex_not_installed';
        return {
          id: 'codex-gpt',
          available: false,
          exe: null,
          reason,
          warnings: [warning],
          capabilities: caps,
        };
      }
      return {
        id: 'codex-gpt',
        available: true,
        exe: res.exe,
        reason: null,
        warnings: [],
        capabilities: caps,
      };
    },
    start(spec, ctx) {
      return instance.start(spec, ctx);
    },
    reconcileRun: instance.reconcileRun,
  };
}

function wrapHermesDriver({ hermesAcp = null, worktrees = null, dataDir = null, probeExe = probeHermesExe } = {}) {
  const instance = hermesAcp || createHermesAcp({ worktrees, dataDir, probeExe });
  return {
    id: 'hermes-acp',
    capabilities: instance.capabilities || getDriverCapabilities('hermes-acp'),
    probe: () => instance.probe(),
    start: (spec, ctx) => instance.start(spec, ctx),
  };
}

/**
 * 创建默认三驱动（agy-acp、codex-gpt、hermes-acp）列表。
 */
export function createDefaultDrivers({
  agyAcp = null,
  codexGpt = null,
  hermesAcp = null,
  worktrees = null,
  dataDir = null,
  resolveAgy = resolveAgyExe,
  probeCodex = probeCodexExe,
  probeHermes = probeHermesExe,
} = {}) {
  return [
    wrapAgyDriver({ agyAcp, worktrees, resolveExe: resolveAgy }),
    wrapCodexDriver({ codexGpt, probeExe: probeCodex }),
    wrapHermesDriver({ hermesAcp, worktrees, dataDir, probeExe: probeHermes }),
  ];
}

/**
 * 按 静态声明 × 实时探测 × 本次请求 计算有效能力交集；不满足时诚实披露原因与 warnings，绝不静默降级或换驱动。
 */
export function computeEffectiveCapabilities({
  driverId,
  staticCapabilities = null,
  probeResult = null,
  request = {},
} = {}) {
  const req = request && typeof request === 'object' ? request : {};
  const warnings = [];
  const unsatisfied = [];

  if (!staticCapabilities || typeof staticCapabilities !== 'object') {
    return Object.freeze({
      ok: false,
      available: false,
      driverId: driverId ?? null,
      reason: 'driver_not_registered',
      warnings: Object.freeze(['driver_not_registered']),
      requested: Object.freeze({ ...req }),
      capabilities: null,
      effective: null,
      unsatisfied: Object.freeze(['driver']),
    });
  }

  const probeWarnings = Array.isArray(probeResult?.warnings) ? probeResult.warnings : [];
  for (const w of probeWarnings) {
    if (typeof w === 'string' && w.trim() && !warnings.includes(w)) warnings.push(w);
  }

  if (!probeResult || probeResult.available !== true) {
    const reason = probeResult?.reason || 'driver_unavailable';
    return Object.freeze({
      ok: false,
      available: false,
      driverId: driverId ?? staticCapabilities.adapter ?? null,
      reason,
      warnings: Object.freeze(warnings.length > 0 ? warnings : [reason]),
      requested: Object.freeze({ ...req }),
      capabilities: Object.freeze({ ...staticCapabilities }),
      effective: null,
      unsatisfied: Object.freeze(['available']),
    });
  }

  const probeCaps = probeResult.capabilities && typeof probeResult.capabilities === 'object'
    ? probeResult.capabilities
    : null;

  const intersectBool = (key) => Boolean(staticCapabilities[key] === true && (!probeCaps || probeCaps[key] !== false));
  const effectiveStop =
    probeCaps?.stop && probeCaps.stop !== staticCapabilities.stop
      ? null
      : (staticCapabilities.stop ?? null);
  const effectiveMemoryIsolation =
    probeCaps?.memoryIsolation && probeCaps.memoryIsolation !== staticCapabilities.memoryIsolation
      ? 'none'
      : (staticCapabilities.memoryIsolation ?? 'none');

  const effective = Object.freeze({
    adapter: staticCapabilities.adapter ?? driverId,
    role: staticCapabilities.role ?? null,
    stop: effectiveStop,
    inlinePeer: intersectBool('inlinePeer'),
    resumeSession: intersectBool('resumeSession'),
    supportsImages: intersectBool('supportsImages'),
    supportsWorktree: intersectBool('supportsWorktree'),
    memoryIsolation: effectiveMemoryIsolation,
    defaultMemoryScope: staticCapabilities.defaultMemoryScope ?? null,
  });

  if (req.inlinePeer === true && !effective.inlinePeer) {
    unsatisfied.push('inlinePeer');
    warnings.push('inline_peer_unsupported');
  }
  if (req.resumeSession === true && !effective.resumeSession) {
    unsatisfied.push('resumeSession');
    warnings.push('resume_unsupported');
  }
  if (req.supportsImages === true && !effective.supportsImages) {
    unsatisfied.push('supportsImages');
    warnings.push('images_unsupported');
  }
  if (req.supportsWorktree === true && !effective.supportsWorktree) {
    unsatisfied.push('supportsWorktree');
    warnings.push('worktree_unsupported');
  }
  if (req.requireMemoryIsolation === true && effective.memoryIsolation === 'none') {
    unsatisfied.push('memoryIsolation');
    warnings.push('memory_isolation_unsupported');
  }
  if (typeof req.stop === 'string' && req.stop.trim() && effective.stop !== req.stop.trim()) {
    unsatisfied.push('stop');
    warnings.push('stop_mode_unsupported');
  }

  const ok = unsatisfied.length === 0;
  return Object.freeze({
    ok,
    available: true,
    driverId: driverId ?? effective.adapter,
    reason: ok ? null : 'capability_unsupported',
    warnings: Object.freeze(warnings),
    requested: Object.freeze({ ...req }),
    capabilities: Object.freeze({ ...staticCapabilities }),
    effective,
    unsatisfied: Object.freeze(unsatisfied),
  });
}

/**
 * 创建统一驱动注册表（未传入 drivers 时默认注册 agy-acp、codex-gpt、hermes-acp）。
 */
export function createDriverRegistry({ drivers = undefined, defaultsOptions = undefined } = {}) {
  const list = Array.isArray(drivers) ? drivers : createDefaultDrivers(defaultsOptions);
  const byId = new Map();
  for (const drv of list) {
    if (!drv || typeof drv !== 'object' || typeof drv.id !== 'string' || !drv.id.trim()) {
      throw new Error('[driver-registry] 驱动缺少有效 id。');
    }
    const id = drv.id.trim();
    if (byId.has(id)) {
      throw new Error(`[driver-registry] 重复注册驱动：${id}`);
    }
    byId.set(id, {
      ...drv,
      id,
      capabilities: drv.capabilities ?? getDriverCapabilities(id),
    });
  }

  function get(id) {
    if (typeof id !== 'string') return null;
    return byId.get(id.trim()) ?? null;
  }

  async function probe(id) {
    const drv = get(id);
    if (!drv) {
      return Object.freeze({
        id: typeof id === 'string' ? id : null,
        available: false,
        reason: 'driver_not_registered',
        warnings: Object.freeze(['driver_not_registered']),
        capabilities: null,
      });
    }
    try {
      const raw = typeof drv.probe === 'function'
        ? await drv.probe()
        : { available: true, reason: null, warnings: [], capabilities: drv.capabilities };
      return normalizeProbeOutput(drv.id, raw, drv.capabilities);
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'probe_failed';
      return normalizeProbeOutput(
        drv.id,
        { available: false, reason: code, warnings: ['probe_failed'], capabilities: drv.capabilities },
        drv.capabilities,
      );
    }
  }

  async function probeAll() {
    const out = {};
    for (const id of byId.keys()) {
      out[id] = await probe(id);
    }
    return out;
  }

  async function resolveEffectiveCapabilities({ driverId, probeResult = null, request = {} } = {}) {
    const drv = get(driverId);
    if (!drv) {
      return computeEffectiveCapabilities({
        driverId,
        staticCapabilities: null,
        probeResult: null,
        request,
      });
    }
    const liveProbe = probeResult ?? await probe(drv.id);
    return computeEffectiveCapabilities({
      driverId: drv.id,
      staticCapabilities: drv.capabilities,
      probeResult: liveProbe,
      request,
    });
  }

  return {
    list: () => Object.freeze([...byId.values()].map((d) => Object.freeze({ id: d.id, capabilities: d.capabilities }))),
    get,
    has: (id) => Boolean(get(id)),
    probe,
    probeAll,
    resolveEffectiveCapabilities,
  };
}
