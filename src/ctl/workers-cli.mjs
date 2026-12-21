// src/ctl/workers-cli.mjs — Worker CLI 参数解析、探测目标选择与输出载荷投影（仅供 scripts/lib/workers-ctl.mjs 及 ctl 门面使用）。
import {
  REGISTERED_DRIVERS,
  WORKERS_V2_SCHEMA_VERSION,
  isValidMemoryScope,
  isValidRegisteredDriver,
  resolveEffectiveDriverPriority,
  validateDriverPriority,
} from '../shared/workers.mjs';
import { CTL_EXIT_CODES, CtlError } from './errors.mjs';

/**
 * 统一投影 workers list 输出载荷。
 */
export function formatWorkersListPayload(state, { hermesAvailable = null, codexAvailable = null } = {}) {
  return {
    ok: true,
    schemaVersion: state.registry.schemaVersion ?? WORKERS_V2_SCHEMA_VERSION,
    source: state.registry.source,
    revision: state.registry.revision,
    exists: state.exists,
    driverPriority: resolveEffectiveDriverPriority(state.registry.driverPriority),
    ...(codexAvailable !== null ? { codexAvailable: Boolean(codexAvailable) } : {}),
    ...(hermesAvailable !== null ? { hermesAvailable: Boolean(hermesAvailable) } : {}),
    workers: state.registry.workers,
  };
}

/**
 * 统一投影 workers check 输出载荷。
 */
export function formatWorkersCheckPayload(state) {
  return {
    ok: true,
    status: 'ok',
    schemaVersion: state.registry.schemaVersion ?? WORKERS_V2_SCHEMA_VERSION,
    source: state.registry.source,
    revision: state.registry.revision,
    activeCount: state.registry.workers.filter((w) => w.enabled).length,
    exists: state.exists,
  };
}

function requireNonEmptyCliFlagValue(value, flag, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CtlError('USAGE', `${label} 参数 ${flag} 不能为空或纯空白。`);
  }
  return value;
}

/**
 * 解析 workers probe 子命令参数（供 scripts/lib/workers-ctl.mjs 使用）。
 */
export function parseWorkersProbeArgs(args, { label = 'workers probe' } = {}) {
  let id = undefined;
  let model = undefined;
  let effort = undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--id' && i + 1 < args.length) {
      id = requireNonEmptyCliFlagValue(args[++i], '--id', label);
    } else if (arg.startsWith('--id=')) {
      id = requireNonEmptyCliFlagValue(arg.slice('--id='.length), '--id', label);
    } else if (arg === '--model' && i + 1 < args.length) {
      model = requireNonEmptyCliFlagValue(args[++i], '--model', label);
    } else if (arg.startsWith('--model=')) {
      model = requireNonEmptyCliFlagValue(arg.slice('--model='.length), '--model', label);
    } else if (arg === '--effort' && i + 1 < args.length) {
      effort = requireNonEmptyCliFlagValue(args[++i], '--effort', label);
    } else if (arg.startsWith('--effort=')) {
      effort = requireNonEmptyCliFlagValue(arg.slice('--effort='.length), '--effort', label);
    } else {
      throw new CtlError('USAGE', `${label} 存在未知或不完整参数：${arg}`);
    }
  }
  if (id !== undefined && (model !== undefined || effort !== undefined)) {
    throw new CtlError('USAGE', `${label} 的 --id 与 --model/--effort 互斥。`);
  }
  if (id === undefined && (model !== undefined) !== (effort !== undefined)) {
    throw new CtlError('USAGE', `${label} 指定 --model 时必须同时指定 --effort。`);
  }
  return { id, model, effort };
}

/**
 * 解析 workers set/add/remove/priority/reset 变更子命令参数（供 scripts/lib/workers-ctl.mjs 使用）。
 */
export function parseWorkersMutationArgs(args, { labelPrefix = 'workers' } = {}) {
  const sub = args[0];
  if (sub === 'reset') {
    let reload = false;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === '--reload') reload = true;
      else throw new CtlError('USAGE', `${labelPrefix} reset 存在未知参数：${args[i]}`);
    }
    return { subcommand: 'reset', reload };
  }
  if (sub === 'remove') {
    const targetId = args[1];
    if (!targetId || targetId.startsWith('-')) {
      throw new CtlError('USAGE', `${labelPrefix} remove 必须指定 custom-* 预设 ID。`);
    }
    let reload = false;
    for (let i = 2; i < args.length; i += 1) {
      if (args[i] === '--reload') reload = true;
      else throw new CtlError('USAGE', `${labelPrefix} remove 存在未知参数：${args[i]}`);
    }
    return { subcommand: 'remove', targetId, reload };
  }
  if (sub === 'priority') {
    const label = `${labelPrefix} priority`;
    let rawOrder = undefined;
    let clear = false;
    let reload = false;
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--reload') {
        reload = true;
      } else if (arg === '--clear') {
        if (rawOrder !== undefined) throw new CtlError('USAGE', `${label} 的 --clear 与驱动顺序参数互斥。`);
        clear = true;
      } else if (arg.startsWith('-')) {
        throw new CtlError('USAGE', `${label} 存在未知参数：${arg}`);
      } else {
        if (clear) throw new CtlError('USAGE', `${label} 的 --clear 与驱动顺序参数互斥。`);
        if (rawOrder !== undefined) throw new CtlError('USAGE', `${label} 仅接受单个逗号分隔的驱动列表参数。`);
        rawOrder = requireNonEmptyCliFlagValue(arg, '<drivers>', label);
      }
    }
    if (!clear && rawOrder === undefined) {
      throw new CtlError('USAGE', `${label} 必须指定逗号分隔的驱动列表（${REGISTERED_DRIVERS.join(',')}）或 --clear。`);
    }
    if (clear) {
      return { subcommand: 'priority', driverPriority: null, reload };
    }
    const items = rawOrder.split(',').map((s) => s.trim());
    if (items.some((s) => s.length === 0)) {
      throw new CtlError('USAGE', `${label} 驱动列表包含空项：${rawOrder}`);
    }
    let validated;
    try {
      validated = validateDriverPriority(items, `${label}`);
    } catch (err) {
      throw new CtlError('USAGE', err?.message || `${label} 取值非法。`);
    }
    return { subcommand: 'priority', driverPriority: [...validated], reload };
  }
  if (sub === 'set' || sub === 'add') {
    const targetId = args[1];
    if (!targetId || targetId.startsWith('-')) {
      throw new CtlError('USAGE', `${labelPrefix} ${sub} 必须指定目标 ID。`);
    }
    const label = `${labelPrefix} ${sub}`;
    const isAdd = sub === 'add';
    let adapter = undefined;
    let model = undefined;
    let effort = undefined;
    let displayLabel = undefined;
    let purposeHint = undefined;
    let enabled = undefined;
    let memoryScope = undefined;
    let inlinePeer = undefined;
    let reload = false;
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--adapter' && i + 1 < args.length) {
        if (adapter !== undefined) throw new CtlError('USAGE', '参数 --adapter 重复。');
        adapter = requireNonEmptyCliFlagValue(args[++i], '--adapter', label);
      } else if (arg.startsWith('--adapter=')) {
        if (adapter !== undefined) throw new CtlError('USAGE', '参数 --adapter 重复。');
        adapter = requireNonEmptyCliFlagValue(arg.slice('--adapter='.length), '--adapter', label);
      } else if (arg === '--model' && i + 1 < args.length) {
        if (model !== undefined) throw new CtlError('USAGE', '参数 --model 重复或与 --clear-model 互斥。');
        model = requireNonEmptyCliFlagValue(args[++i], '--model', label);
      } else if (arg.startsWith('--model=')) {
        if (model !== undefined) throw new CtlError('USAGE', '参数 --model 重复或与 --clear-model 互斥。');
        model = requireNonEmptyCliFlagValue(arg.slice('--model='.length), '--model', label);
      } else if (arg === '--clear-model') {
        if (isAdd) throw new CtlError('USAGE', `${labelPrefix} add 不支持 --clear-model。`);
        if (model !== undefined) throw new CtlError('USAGE', '--model 与 --clear-model 互斥。');
        model = null;
      } else if (arg === '--effort' && i + 1 < args.length) {
        if (effort !== undefined) throw new CtlError('USAGE', '参数 --effort 重复或与 --clear-effort 互斥。');
        effort = requireNonEmptyCliFlagValue(args[++i], '--effort', label);
      } else if (arg.startsWith('--effort=')) {
        if (effort !== undefined) throw new CtlError('USAGE', '参数 --effort 重复或与 --clear-effort 互斥。');
        effort = requireNonEmptyCliFlagValue(arg.slice('--effort='.length), '--effort', label);
      } else if (arg === '--clear-effort') {
        if (isAdd) throw new CtlError('USAGE', `${labelPrefix} add 不支持 --clear-effort。`);
        if (effort !== undefined) throw new CtlError('USAGE', '--effort 与 --clear-effort 互斥。');
        effort = null;
      } else if (arg === '--memory-scope' && i + 1 < args.length) {
        if (memoryScope !== undefined) throw new CtlError('USAGE', '参数 --memory-scope 重复或与 --clear-memory-scope 互斥。');
        const val = requireNonEmptyCliFlagValue(args[++i], '--memory-scope', label);
        if (!isValidMemoryScope(val)) {
          throw new CtlError('USAGE', `--memory-scope 取值非法（支持 run | case | project | worker）：${val}`);
        }
        memoryScope = val;
      } else if (arg.startsWith('--memory-scope=')) {
        if (memoryScope !== undefined) throw new CtlError('USAGE', '参数 --memory-scope 重复或与 --clear-memory-scope 互斥。');
        const val = requireNonEmptyCliFlagValue(arg.slice('--memory-scope='.length), '--memory-scope', label);
        if (!isValidMemoryScope(val)) {
          throw new CtlError('USAGE', `--memory-scope 取值非法（支持 run | case | project | worker）：${val}`);
        }
        memoryScope = val;
      } else if (arg === '--clear-memory-scope') {
        if (isAdd) throw new CtlError('USAGE', `${labelPrefix} add 不支持 --clear-memory-scope。`);
        if (memoryScope !== undefined) throw new CtlError('USAGE', '--memory-scope 与 --clear-memory-scope 互斥或重复。');
        memoryScope = null;
      } else if (arg === '--inline-peer') {
        if (inlinePeer !== undefined) throw new CtlError('USAGE', '--inline-peer / --no-inline-peer / --clear-inline-peer 互斥或重复。');
        inlinePeer = true;
      } else if (arg === '--no-inline-peer') {
        if (inlinePeer !== undefined) throw new CtlError('USAGE', '--inline-peer / --no-inline-peer / --clear-inline-peer 互斥或重复。');
        inlinePeer = false;
      } else if (arg === '--clear-inline-peer') {
        if (isAdd) throw new CtlError('USAGE', `${labelPrefix} add 不支持 --clear-inline-peer。`);
        if (inlinePeer !== undefined) throw new CtlError('USAGE', '--inline-peer / --no-inline-peer / --clear-inline-peer 互斥或重复。');
        inlinePeer = null;
      } else if (arg === '--label' && i + 1 < args.length) {
        displayLabel = requireNonEmptyCliFlagValue(args[++i], '--label', label);
      } else if (arg.startsWith('--label=')) {
        displayLabel = requireNonEmptyCliFlagValue(arg.slice('--label='.length), '--label', label);
      } else if (arg === '--hint' && i + 1 < args.length) {
        purposeHint = requireNonEmptyCliFlagValue(args[++i], '--hint', label);
      } else if (arg.startsWith('--hint=')) {
        purposeHint = requireNonEmptyCliFlagValue(arg.slice('--hint='.length), '--hint', label);
      } else if (arg === '--enable') {
        if (enabled === false) throw new CtlError('USAGE', '--enable 与 --disable 互斥。');
        enabled = true;
      } else if (arg === '--disable') {
        if (enabled === true) throw new CtlError('USAGE', '--enable 与 --disable 互斥。');
        enabled = false;
      } else if (arg === '--reload') {
        reload = true;
      } else {
        throw new CtlError('USAGE', `${label} 存在未知或不完整参数：${arg}`);
      }
    }
    if (adapter !== undefined && !isValidRegisteredDriver(adapter)) {
      throw new CtlError('USAGE', `adapter 必须为已注册驱动（${REGISTERED_DRIVERS.join(' | ')}），收到：${String(adapter)}`);
    }
    if (!isAdd) {
      if (
        adapter === undefined &&
        model === undefined &&
        effort === undefined &&
        displayLabel === undefined &&
        purposeHint === undefined &&
        enabled === undefined &&
        memoryScope === undefined &&
        inlinePeer === undefined
      ) {
        throw new CtlError('USAGE', `${label} ${targetId} 至少需要提供一个变更参数。`);
      }
    }
    return {
      subcommand: sub,
      targetId,
      adapter: isAdd ? (adapter ?? 'agy-acp') : adapter,
      model,
      effort,
      label: displayLabel,
      purposeHint,
      enabled,
      memoryScope,
      inlinePeer,
      reload,
    };
  }
  throw new CtlError('USAGE', `${labelPrefix} 子命令非法（支持：set | add | remove | priority | reset）。`);
}

/**
 * 根据生效注册表与参数构造零提示词探针目标列表（默认探测 ACP + Hermes 预设可用性，显式 --id 精准路由对应驱动）。
 */
export function buildWorkersProbeTargets(registryWorkers, { id, model, effort } = {}) {
  if (model && effort) {
    return [{ id: null, adapter: 'agy-acp', model, effort }];
  }
  if (id === 'hermes-acp' || id === 'hermes') {
    return [{ id, adapter: 'hermes-acp', model: null, effort: null }];
  }
  const targets = [];
  for (const w of registryWorkers || []) {
    if (id && w.id === id) {
      targets.push({ id: w.id, adapter: w.adapter, model: w.model ?? null, effort: w.effort ?? null });
      continue;
    }
    if (id) continue;
    if (w.adapter === 'agy-acp') {
      targets.push({ id: w.id, adapter: 'agy-acp', model: w.model, effort: w.effort });
    } else if (w.adapter === 'hermes-acp') {
      targets.push({ id: w.id, adapter: 'hermes-acp', model: w.model ?? null, effort: w.effort ?? null });
    }
  }
  if (id && targets.length === 0) {
    throw new CtlError('USAGE', `未找到可探针的 Worker：${id}`);
  }
  return targets;
}

/**
 * 统一核验 workers 变更后 --reload 生效状态并拼装脱敏摘要与退出码。
 */
export function buildWorkersWriteSummary({
  subcommand,
  writeResult,
  reload = false,
  reloadResult = null,
  includeSubcommand = false,
}) {
  const expectedRevision = writeResult.registry.revision;
  const offlinePendingLazyStart = Boolean(
    reload && reloadResult?.ok && reloadResult?.offlinePendingLazyStart === true,
  );
  const effectiveRevision =
    reload && Number.isSafeInteger(reloadResult?.workersRevision)
      ? reloadResult.workersRevision
      : null;
  const effectiveWorkersStatus = reload ? (reloadResult?.workersStatus ?? null) : null;
  const workersEffective = !reload || offlinePendingLazyStart || Boolean(
    reloadResult?.ok &&
      effectiveWorkersStatus === 'ok' &&
      effectiveRevision === expectedRevision,
  );
  const allOk = !reload || workersEffective;
  const reloaded = Boolean(
    reloadResult?.ok ||
      reloadResult?.observedRotation ||
      reloadResult?.reloadState === 'rotated',
  );
  const reloadCode = !reload
    ? undefined
    : reloadResult?.ok && !workersEffective
      ? 'WORKERS_NOT_EFFECTIVE'
      : (reloadResult?.code ?? 'OK');
  const summary = {
    ok: allOk,
    written: true,
    ...(includeSubcommand ? { command: 'workers', subcommand } : {}),
    source: writeResult.registry.source,
    revision: expectedRevision,
    ...(reload
      ? {
          reloaded,
          workersEffective,
          effectiveRevision,
          workersStatus: effectiveWorkersStatus,
          ...(offlinePendingLazyStart ? { offlinePendingLazyStart: true } : {}),
          reloadCode,
        }
      : {}),
  };
  const exitCode = allOk
    ? 0
    : reloadResult?.ok
      ? CTL_EXIT_CODES.INTERNAL
      : (reloadResult?.exitCode ?? CTL_EXIT_CODES.INTERNAL);
  return {
    ok: allOk,
    exitCode,
    code: allOk ? 'OK' : reloadCode,
    summary,
  };
}
