// scripts/lib/workers-ctl.mjs — Layer 2：开发便捷 Worker 管理命令（委派复用 src/ctl/workers.mjs 与 sidecar-control.mjs）。
import path from 'node:path';
import {
  normalizeLocalDataDir,
  withConfigWriteLock,
} from '../../src/platform/fs-security.mjs';
import {
  WORKERS_FILENAME,
  buildWorkersAddMutation,
  buildWorkersPriorityMutation,
  buildWorkersProbeTargets,
  buildWorkersRemoveMutation,
  buildWorkersSetMutation,
  buildWorkersWriteSummary,
  formatWorkersCheckPayload,
  formatWorkersListPayload,
  parseWorkersMutationArgs,
  parseWorkersProbeArgs as parseWorkersProbeArgsShared,
  probeAcpWorkerConfig,
  probeGptWorkerConfig,
  probeHermesWorkerConfig,
  readExistingWorkersStrict,
  resetWorkersConfig,
  resolveConfiguredAgyExe,
  writeWorkersConfigAtomic,
} from '../../src/ctl/workers.mjs';
import {
  LiveStageError,
  PLUGIN_NAME,
  getUserHome,
  hasWorkerRoleMarker,
  wrapCtlError,
} from './common.mjs';
import { reloadSidecar } from './sidecar-control.mjs';

function assertNotWorkerContext(env = process.env) {
  if (hasWorkerRoleMarker(env)) {
    throw new LiveStageError('WORKER_CONTEXT', '检测到 Worker 隔离标记，拒绝执行 Worker 运维命令。');
  }
}

export async function cmdWorkersList({ env = process.env, probeHermesFn = probeHermesWorkerConfig } = {}) {
  assertNotWorkerContext(env);
  try {
    const rawDataDir = path.join(getUserHome(env), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
    const dataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: false });
    const state = readExistingWorkersStrict(dataDir, path.join(dataDir, WORKERS_FILENAME));
    const hermesRes = await probeHermesFn({ env }).catch(() => ({ available: false }));
    process.stdout.write(
      `${JSON.stringify(formatWorkersListPayload(state, { hermesAvailable: hermesRes?.available === true }), null, 2)}\n`,
    );
  } catch (err) {
    throw wrapCtlError(err);
  }
}

export async function cmdWorkersCheck({ env = process.env } = {}) {
  assertNotWorkerContext(env);
  try {
    const rawDataDir = path.join(getUserHome(env), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
    const dataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: false });
    const state = readExistingWorkersStrict(dataDir, path.join(dataDir, WORKERS_FILENAME));
    process.stdout.write(`${JSON.stringify(formatWorkersCheckPayload(state), null, 2)}\n`);
  } catch (err) {
    throw wrapCtlError(err);
  }
}

export function parseWorkersProbeArgs(rest) {
  try {
    return parseWorkersProbeArgsShared(rest, { label: 'workers-probe' });
  } catch (err) {
    throw wrapCtlError(err);
  }
}

export async function cmdWorkersProbe(
  rest,
  {
    env = process.env,
    probeFn = probeAcpWorkerConfig,
    probeGptFn = probeGptWorkerConfig,
    probeHermesFn = probeHermesWorkerConfig,
  } = {},
) {
  assertNotWorkerContext(env);
  try {
    const { id, model, effort } = parseWorkersProbeArgs(rest);
    let targets;
    if (model && effort) {
      targets = buildWorkersProbeTargets([], { model, effort });
    } else {
      const rawDataDir = path.join(getUserHome(env), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
      const dataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: false });
      const state = readExistingWorkersStrict(dataDir, path.join(dataDir, WORKERS_FILENAME));
      targets = buildWorkersProbeTargets(state.registry.workers, { id });
    }
    const needsAgy = targets.some((t) => t.adapter === 'agy-acp');
    const agyExe = needsAgy ? resolveConfiguredAgyExe(env) : null;
    const results = [];
    for (const t of targets) {
      const r = t.adapter === 'codex-gpt'
        ? await probeGptFn({ model: t.model, effort: t.effort, env })
        : t.adapter === 'hermes-acp'
          ? await probeHermesFn({ model: t.model, effort: t.effort, env, handshake: true })
          : await probeFn({ model: t.model, effort: t.effort, agyExe, env });
      results.push({ id: t.id, ...r });
    }
    const allOk = results.every((r) => r.ok === true && r.cleanupOk !== false);
    process.stdout.write(`${JSON.stringify({ ok: allOk, results }, null, 2)}\n`);
    if (!allOk) process.exitCode = 1;
  } catch (err) {
    throw wrapCtlError(err);
  }
}

export function parseConfigureWorkersArgs(rest) {
  try {
    const { subcommand, ...fields } = parseWorkersMutationArgs(rest, { labelPrefix: 'configure-workers' });
    return { sub: subcommand, ...fields };
  } catch (err) {
    throw wrapCtlError(err);
  }
}

export async function cmdConfigureWorkers(rest, { env = process.env, reloadFn = reloadSidecar } = {}) {
  assertNotWorkerContext(env);
  try {
    const parsed = parseConfigureWorkersArgs(rest);
    const rawDataDir = path.join(getUserHome(env), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
    const dataDir = normalizeLocalDataDir(rawDataDir, { ensureDir: true });
    const workersPath = path.join(dataDir, WORKERS_FILENAME);

    let writeRes;
    if (parsed.sub === 'reset') {
      writeRes = await resetWorkersConfig(dataDir, workersPath);
    } else {
      writeRes = await withConfigWriteLock(dataDir, async () => {
        const latest = readExistingWorkersStrict(dataDir, workersPath);
        const nextConfig =
          parsed.sub === 'set'
            ? buildWorkersSetMutation(latest.config, {
                slot: parsed.targetId,
                adapter: parsed.adapter,
                model: parsed.model,
                effort: parsed.effort,
                label: parsed.label,
                purposeHint: parsed.purposeHint,
                enabled: parsed.enabled,
                memoryScope: parsed.memoryScope,
                inlinePeer: parsed.inlinePeer,
              })
            : parsed.sub === 'add'
              ? buildWorkersAddMutation(latest.config, {
                  id: parsed.targetId,
                  adapter: parsed.adapter,
                  model: parsed.model,
                  effort: parsed.effort,
                  label: parsed.label,
                  purposeHint: parsed.purposeHint,
                  enabled: parsed.enabled,
                  memoryScope: parsed.memoryScope,
                  inlinePeer: parsed.inlinePeer,
                })
              : parsed.sub === 'priority'
                ? buildWorkersPriorityMutation(latest.config, parsed.driverPriority)
                : buildWorkersRemoveMutation(latest.config, parsed.targetId);
        return writeWorkersConfigAtomic(dataDir, workersPath, nextConfig, { skipValidate: true });
      });
    }

    let reloadRes = null;
    if (parsed.reload) {
      reloadRes = await reloadFn({
        requireVersionMatch: true,
        allowInitialOffline: true,
        allowOfflineAfterDrain: true,
      });
    }
    const outcome = buildWorkersWriteSummary({
      subcommand: parsed.sub,
      writeResult: writeRes,
      reload: parsed.reload,
      reloadResult: reloadRes,
      includeSubcommand: false,
    });
    process.stdout.write(`${JSON.stringify(outcome.summary, null, 2)}\n`);
    if (!outcome.ok) {
      process.exitCode = outcome.exitCode;
    }
  } catch (err) {
    throw wrapCtlError(err);
  }
}
