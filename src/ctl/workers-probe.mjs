// src/ctl/workers-probe.mjs — 零提示词 Worker 协议探针（共享 ACP 生命周期与配置校验骨架，复用 platform/process-tree.mjs 与 platform/acp-options.mjs）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { OVERSEER_VERSION } from '../shared/contract.mjs';
import { pickNonEmptyString, redactSensitiveText } from '../shared/primitives.mjs';
import {
  getDriverCapabilities,
  isValidGptWorkerEffort,
  isValidWorkerEffort,
  isValidWorkerModelSlug,
} from '../shared/workers.mjs';
import { findConfigOption, flattenOptionChoices } from '../platform/acp-options.mjs';
import { resolveAgyExeSync } from '../platform/agy-exe.mjs';
import { findCodexExe } from '../platform/codex-exe.mjs';
import { connectCodexStdio, rejectHeadlessServerRequest } from '../platform/codex-stdio.mjs';
import { resolveSpawnSpec } from '../platform/discovery.mjs';
import { buildWorkerEnv } from '../platform/fs-security.mjs';
import { buildHermesEnv, probeHermesExe, resolveHermesChoiceValue } from '../platform/hermes-exe.mjs';
import { terminateProcessTree } from '../platform/process-tree.mjs';
import { CtlError } from './errors.mjs';

function sanitizeProbeErrorText(raw, maxLen = 240) {
  const cleaned = redactSensitiveText(String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'unknown';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function resolveConfiguredAgyExe(env = process.env, fsImpl = fs) {
  return resolveAgyExeSync({ env, fsImpl });
}

function createAcpProbeRpcClient(child) {
  let nextId = 1;
  const pending = new Map();

  const rejectAll = (err) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const rpc = (method, params, ms) =>
    new Promise((resolve, reject) => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
        reject(new Error('ACP stdin 不可写'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP RPC 超时: ${method}`));
      }, Math.max(500, ms));
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (writeErr) => {
          if (!writeErr) return;
          const entry = pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(id);
            entry.reject(writeErr);
          }
        });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const safeMsg = sanitizeProbeErrorText(msg.error.message || `ACP error ${msg.error.code}`);
        entry.reject(new Error(safeMsg));
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  return { rl, rpc, rejectAll };
}

/**
 * 共享 ACP 探针配置选项应用与回读校验循环（由 AGY 与 Hermes 探针复用）。
 */
async function applyAndVerifyAcpOptions({
  rpc,
  sessionId,
  initialOptions,
  targets,
  timeoutMs,
  readObserved,
  resolveChoice,
}) {
  let options = Array.isArray(initialOptions) ? initialOptions : [];
  const warnings = [];
  const mismatches = [];
  const resolvedValues = new Map();

  for (const req of targets) {
    const opt = findConfigOption(options, req.keys);
    if (!opt) {
      mismatches.push({ id: req.id, requested: req.value, observed: null, reason: 'option_missing' });
      continue;
    }
    const choices = flattenOptionChoices(opt);
    const choiceRes = resolveChoice(choices, req);
    if (!choiceRes.ok) {
      if (choiceRes.warning && !warnings.includes(choiceRes.warning)) {
        warnings.push(choiceRes.warning);
      }
      mismatches.push({
        id: req.id,
        requested: req.value,
        observed: opt.currentValue ?? null,
        reason: choiceRes.reason,
      });
      continue;
    }
    try {
      const setRes = await rpc(
        'session/set_config_option',
        { sessionId, configId: opt.id, value: choiceRes.value },
        timeoutMs,
      );
      resolvedValues.set(req.id, choiceRes.value);
      if (Array.isArray(setRes?.configOptions)) {
        options = setRes.configOptions;
      } else {
        mismatches.push({ id: req.id, requested: req.value, observed: opt.currentValue ?? null, reason: 'readback_missing' });
      }
    } catch {
      mismatches.push({ id: req.id, requested: req.value, observed: opt.currentValue ?? null, reason: 'set_failed' });
    }
  }

  const observed = readObserved(options);
  for (const req of targets) {
    const expected = req.useResolved ? (resolvedValues.get(req.id) ?? req.value) : req.value;
    const actualVal = observed[req.observedKey];
    if (actualVal !== expected) {
      if (req.driftWarning && actualVal !== null && !warnings.includes(req.driftWarning)) {
        warnings.push(req.driftWarning);
      }
      if (!mismatches.some((m) => m.id === req.id)) {
        mismatches.push({ id: req.id, requested: req.value, observed: actualVal, reason: 'value_differs' });
      }
    }
  }

  return { options, observed, warnings, mismatches };
}

async function cleanupAcpProbeProcessTree({
  child,
  sessionId,
  client,
  isAlive,
  waitForExit,
  exitConfirmed,
  tmpGeminiDir,
  exitWaitMs,
  platform,
  taskkillFn,
  execFileFn,
  rmSyncFn,
}) {
  if (sessionId && client?.rpc && child?.stdin && !child.stdin.destroyed && child.stdin.writable) {
    await client.rpc('session/close', { sessionId }, 1_000).catch(() => {});
  }
  try { client?.rl?.close(); } catch {}
  client?.rejectAll(new Error('probe finished'));
  try { child?.stdin?.end(); } catch {}

  let exited = !child || !isAlive();
  if (!exited) {
    exited = await waitForExit(exitWaitMs);
  }
  let treeKillFailed = false;
  if (!exited && child) {
    if (typeof taskkillFn === 'function' && platform === 'win32') {
      if (Number.isSafeInteger(child.pid) && child.pid > 0) {
        const tk = await Promise.resolve(taskkillFn(child.pid));
        if (!tk || tk.ok !== true) {
          treeKillFailed = true;
        }
      } else {
        treeKillFailed = true;
      }
      try { child.kill(); } catch {}
      exited = await waitForExit(exitWaitMs);
    } else {
      const tkRes = await terminateProcessTree(child, {
        pid: child.pid,
        platform,
        timeoutMs: Math.max(1, exitWaitMs),
        isExitSeen: () => !isAlive(),
        waitExitFn: waitForExit,
        execFileFn,
      });
      // Windows 下仅 killExit === 0 且无 residualRisk 才确认整树已停稳；128(notFound)/null 均视作子孙未证实清理
      if (tkRes.residualRisk || (platform === 'win32' && tkRes.killExit !== 0)) {
        treeKillFailed = true;
      }
      // POSIX 组不存在（如未组长化的测试桩）且对象仍存活时兜底触发 child.kill()
      if (platform !== 'win32' && tkRes.notFound && isAlive()) {
        try { child.kill(); } catch {}
      }
      exited = await waitForExit(exitWaitMs);
    }
  }

  let cleanupOk = false;
  if (exitConfirmed()) {
    try {
      if (tmpGeminiDir) {
        rmSyncFn(tmpGeminiDir, { recursive: true, force: true });
      }
      cleanupOk = !treeKillFailed;
    } catch {}
  }
  return cleanupOk;
}

/**
 * 共享零提示词 ACP 探针进程生命周期（initialize → session/new → verifySession → session/close + 进程树停稳清理）。
 */
async function runAcpProbeSession({
  driverLabel,
  spawnSpec,
  cwd,
  childEnv,
  tmpGeminiDir,
  spawnFn,
  timeoutMs,
  exitWaitMs,
  platform,
  taskkillFn,
  execFileFn,
  rmSyncFn,
  verifySession,
  buildNoSessionOutcome,
  buildErrorOutcome,
  decorateOutcome,
}) {
  let child = null;
  let client = null;
  let sessionId = null;
  let childExited = false;
  let spawnFailed = false;
  let resolveExit = null;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const isAlive = () => Boolean(child && !childExited && !spawnFailed && child.exitCode === null && child.signalCode === null);
  const waitForExit = async (ms) => {
    if (!isAlive()) return true;
    let timer = null;
    await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, ms));
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
    return !isAlive();
  };

  let outcome;
  try {
    child = spawnFn(spawnSpec.exe, spawnSpec.args, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(platform !== 'win32' ? { detached: true } : {}),
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.stdin?.on?.('error', (err) => client?.rejectAll(err));
    child.stderr?.resume?.();
    child.on('error', (err) => {
      client?.rejectAll(err);
      if (child?.pid === undefined) {
        spawnFailed = true;
        resolveExit();
      }
    });
    child.on('exit', () => {
      childExited = true;
      resolveExit();
      client?.rejectAll(new Error(`${driverLabel} 进程已退出`));
    });

    client = createAcpProbeRpcClient(child);
    await client.rpc(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'agy-overseer-probe', version: OVERSEER_VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      timeoutMs,
    );

    const sessionRes = await client.rpc('session/new', { cwd, mcpServers: [] }, timeoutMs);
    sessionId = typeof sessionRes?.sessionId === 'string' ? sessionRes.sessionId : null;
    if (!sessionId) {
      outcome = buildNoSessionOutcome();
    } else {
      outcome = await verifySession({
        rpc: client.rpc,
        sessionId,
        initialOptions: sessionRes?.configOptions,
        timeoutMs,
      });
    }
  } catch (err) {
    outcome = buildErrorOutcome(err);
  } finally {
    const cleanupOk = await cleanupAcpProbeProcessTree({
      child,
      sessionId,
      client,
      isAlive,
      waitForExit,
      exitConfirmed: () => !child || childExited || spawnFailed,
      tmpGeminiDir,
      exitWaitMs,
      platform,
      taskkillFn,
      execFileFn,
      rmSyncFn,
    });
    const probeOk = Boolean(outcome?.ok);
    outcome = decorateOutcome(outcome, { probeOk, cleanupOk });
  }
  return outcome;
}

function summarizeHermesConfigOptions(options) {
  const list = Array.isArray(options) ? options : [];
  const modelOpt = findConfigOption(list, ['model']);
  const availableModels = [];
  if (modelOpt) {
    for (const c of flattenOptionChoices(modelOpt)) {
      if (typeof c?.value === 'string' && c.value.trim() && !availableModels.includes(c.value)) {
        availableModels.push(c.value);
        if (availableModels.length >= 64) break;
      }
    }
  }
  const configOptions = list
    .filter((o) => o && typeof o === 'object' && typeof o.id === 'string')
    .slice(0, 32)
    .map((o) => ({
      id: o.id,
      category: typeof o.category === 'string' ? o.category : null,
      currentValue: typeof o.currentValue === 'string' || o.currentValue === null ? o.currentValue : null,
      choices: flattenOptionChoices(o)
        .map((c) => c?.value)
        .filter((v) => typeof v === 'string' && v.trim())
        .slice(0, 64),
    }));
  return { availableModels, configOptions };
}

function readHermesProbeObserved(options) {
  return {
    model: findConfigOption(options, ['model'])?.currentValue ?? null,
    effort: findConfigOption(options, ['reasoning_effort', 'thought_level', 'effort'])?.currentValue ?? null,
    mode: findConfigOption(options, ['edit_approval_policy', 'mode'])?.currentValue ?? null,
  };
}

async function applyAndVerifyHermesProbeOptions({ rpc, sessionId, initialOptions, model, effort, timeoutMs }) {
  const requested = { model: model ?? null, effort: effort ?? null };
  const targets = [
    ...(requested.model
      ? [{ id: 'model', observedKey: 'model', keys: ['model'], value: requested.model, allowProviderSuffix: true, useResolved: true, driftWarning: 'config_drift' }]
      : []),
    ...(requested.effort
      ? [{ id: 'effort', observedKey: 'effort', keys: ['reasoning_effort', 'thought_level', 'effort'], value: requested.effort, allowProviderSuffix: false, useResolved: false, driftWarning: 'config_drift' }]
      : []),
  ];
  const { options, observed, warnings, mismatches } = await applyAndVerifyAcpOptions({
    rpc,
    sessionId,
    initialOptions,
    targets,
    timeoutMs,
    readObserved: readHermesProbeObserved,
    resolveChoice(choices, req) {
      const choiceRes = resolveHermesChoiceValue(choices, req.value, {
        allowProviderSuffix: req.allowProviderSuffix,
      });
      if (choiceRes.ok) return choiceRes;
      if (choiceRes.ambiguous && req.id === 'model') {
        return { ok: false, warning: 'model_ambiguous', reason: 'model_ambiguous' };
      }
      return { ok: false, reason: 'value_unsupported' };
    },
  });
  const { availableModels, configOptions } = summarizeHermesConfigOptions(options);
  const hasDiff = mismatches.length > 0;
  return {
    ok: true,
    code: 'OK',
    reason: null,
    warnings,
    requested,
    observed,
    actual: observed,
    availableModels,
    configOptions,
    mismatches,
    message: hasDiff
      ? `Hermes ACP 握手探针完成（已披露差异）：当前 ${observed.model ?? '—'}/${observed.effort ?? '—'}/${observed.mode ?? '—'}（未发送模型提示词）。`
      : `Hermes ACP 握手探针通过：${observed.model ?? '—'}/${observed.effort ?? '—'}/${observed.mode ?? '—'}（可用模型 ${availableModels.length} 项，未发送模型提示词）。`,
  };
}

/**
 * 只读探测 Hermes CLI 可用性与驱动能力：
 * - handshake !== true 时仅做轻量可执行文件探测（供 workers-list 使用，绝不拉起 ACP 进程）；
 * - handshake === true 时执行零提示词真实 Hermes ACP 握手（initialize → session/new → 读取/可选校验 configOptions → session/close + 进程树停稳清理）。
 */
export async function probeHermesWorkerConfig({
  model = null,
  effort = null,
  probeExe = probeHermesExe,
  env = process.env,
  handshake = false,
  timeoutMs = 45_000,
  exitWaitMs = 2_000,
  spawnFn = spawn,
  cwd = process.cwd(),
  rmSyncFn = fs.rmSync,
  taskkillFn = null,
  platform = process.platform,
} = {}) {
  const caps = getDriverCapabilities('hermes-acp');
  const normModel = model === undefined || model === null ? null : model;
  const normEffort = effort === undefined || effort === null ? null : effort;
  if (handshake === true) {
    if (normModel !== null && !isValidWorkerModelSlug(normModel)) {
      throw new CtlError('USAGE', `Hermes 探针 model slug 非法：${String(normModel)}`);
    }
    if (normEffort !== null && !isValidGptWorkerEffort(normEffort)) {
      throw new CtlError('USAGE', `Hermes 探针 effort 格式非法：${String(normEffort)}`);
    }
  }

  const res = await Promise.resolve().then(() => probeExe({ env }));
  if (!res?.available || !res?.exe) {
    return {
      ok: false,
      available: false,
      adapter: 'hermes-acp',
      code: 'EXECUTABLE_NOT_FOUND',
      reason: res?.reason || 'executable_not_found',
      warnings: Array.isArray(res?.warnings) && res.warnings.length > 0 ? res.warnings : ['hermes_not_installed'],
      requested: { model: normModel, effort: normEffort },
      observed: null,
      actual: null,
      capabilities: caps,
      message: '未能定位本机 hermes 可执行文件，可通过环境变量 HERMES_CLI_PATH 指定路径。',
      probeOk: false,
      cleanupOk: true,
    };
  }
  if (handshake !== true) {
    return {
      ok: true,
      available: true,
      adapter: 'hermes-acp',
      code: 'OK',
      reason: null,
      warnings: [],
      requested: { model: normModel, effort: normEffort },
      observed: { model: null, effort: null },
      actual: { model: null, effort: null },
      capabilities: caps,
      message: 'Hermes CLI 可用（未发送模型提示词）。',
      probeOk: true,
      cleanupOk: true,
    };
  }

  const childEnv = buildHermesEnv(env);
  const spawnSpec = resolveSpawnSpec(res.exe, ['acp'], { platform, env: childEnv });
  // 绝不将用户 cwd 传给 tmpGeminiDir，避免误删工作目录
  return runAcpProbeSession({
    driverLabel: 'Hermes ACP',
    spawnSpec,
    cwd,
    childEnv,
    tmpGeminiDir: null,
    spawnFn,
    timeoutMs,
    exitWaitMs,
    platform,
    taskkillFn,
    rmSyncFn,
    verifySession: ({ rpc, sessionId, initialOptions, timeoutMs: effTimeout }) =>
      applyAndVerifyHermesProbeOptions({
        rpc,
        sessionId,
        initialOptions,
        model: normModel,
        effort: normEffort,
        timeoutMs: effTimeout,
      }),
    buildNoSessionOutcome: () => ({
      ok: false,
      code: 'PROBE_NO_SESSION',
      reason: 'session_new_failed',
      warnings: [],
      requested: { model: normModel, effort: normEffort },
      observed: null,
      actual: null,
      availableModels: [],
      configOptions: [],
      mismatches: [],
      message: 'Hermes ACP session/new 未返回有效 sessionId。',
    }),
    buildErrorOutcome: (err) => ({
      ok: false,
      code: 'PROBE_FAILED',
      reason: 'probe_failed',
      warnings: [],
      requested: { model: normModel, effort: normEffort },
      observed: null,
      actual: null,
      availableModels: [],
      configOptions: [],
      mismatches: [],
      message: `Hermes ACP 握手探针失败：${sanitizeProbeErrorText(err?.message)}`,
    }),
    decorateOutcome: (outcome, { probeOk, cleanupOk }) => ({
      available: true,
      adapter: 'hermes-acp',
      ...outcome,
      capabilities: caps,
      probeOk,
      cleanupOk,
      ok: Boolean(probeOk && cleanupOk),
    }),
  });
}

function readAcpProbeObserved(options) {
  return {
    model: findConfigOption(options, 'model')?.currentValue ?? null,
    effort: findConfigOption(options, 'thought_level')?.currentValue ?? null,
    mode: findConfigOption(options, 'mode')?.currentValue ?? null,
  };
}

async function applyAndVerifyAcpProbeOptions({ rpc, sessionId, initialOptions, model, effort, mode, timeoutMs }) {
  const requested = { model, effort, mode: mode ?? null };
  const targets = [
    { id: 'model', observedKey: 'model', keys: 'model', value: model, useResolved: false },
    { id: 'thought_level', observedKey: 'effort', keys: 'thought_level', value: effort, useResolved: false },
    ...(typeof mode === 'string' && mode.trim()
      ? [{ id: 'mode', observedKey: 'mode', keys: 'mode', value: mode.trim(), useResolved: false }]
      : []),
  ];
  const { observed, mismatches } = await applyAndVerifyAcpOptions({
    rpc,
    sessionId,
    initialOptions,
    targets,
    timeoutMs,
    readObserved: readAcpProbeObserved,
    resolveChoice(choices, req) {
      if (choices.length > 0 && !choices.some((c) => c?.value === req.value)) {
        return { ok: false, reason: 'value_unsupported' };
      }
      return { ok: true, value: req.value };
    },
  });
  const hasDiff = mismatches.length > 0;
  return {
    ok: true,
    code: 'OK',
    requested,
    observed,
    actual: observed,
    mismatches,
    message: hasDiff
      ? `探针完成（已披露差异）：请求 ${model}/${effort}/${requested.mode ?? '—'}，实际 ${observed.model ?? '—'}/${observed.effort ?? '—'}/${observed.mode ?? '—'}`
      : `探针通过：${observed.model} / ${observed.effort} / ${observed.mode}`,
  };
}

/**
 * 无提示词 ACP 协议探针：initialize + session/new + best-effort session/set_config_option（移除 --sandbox 与 mode==='auto' 硬断言，严禁发送 session/prompt）。
 */
export async function probeAcpWorkerConfig({
  model,
  effort = 'high',
  mode = 'auto',
  agyExe,
  spawnFn = spawn,
  timeoutMs = 15_000,
  exitWaitMs = 2_000,
  rmSyncFn = fs.rmSync,
  taskkillFn = null,
  execFileFn = undefined,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (!isValidWorkerModelSlug(model)) {
    throw new CtlError('USAGE', `探针 model slug 非法：${String(model)}`);
  }
  if (!isValidWorkerEffort(effort)) {
    throw new CtlError('USAGE', `探针 effort 非法：${String(effort)}`);
  }
  if (mode !== undefined && mode !== null && (typeof mode !== 'string' || !mode.trim())) {
    throw new CtlError('USAGE', `探针 mode 非法：${String(mode)}`);
  }

  const effectiveAgyExe = agyExe === undefined ? resolveConfiguredAgyExe(env) : agyExe;
  if (!effectiveAgyExe) {
    return {
      ok: false,
      code: 'PROBE_FAILED',
      requested: { model, effort, mode: mode ?? null },
      observed: null,
      actual: null,
      message: '未能定位本机 agy 可执行文件，可通过 AGY_EXE 指定。',
      probeOk: false,
      cleanupOk: true,
    };
  }

  const tmpGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-worker-probe-'));
  const args = [
    'acp',
    '--process-per-session',
    '--include-default-customizations=false',
    '--disable-telemetry',
    '--gemini-dir',
    tmpGeminiDir,
  ];
  const spawnSpec = resolveSpawnSpec(effectiveAgyExe, args, { platform, env });
  const childEnv = buildWorkerEnv(env);

  return runAcpProbeSession({
    driverLabel: 'ACP',
    spawnSpec,
    cwd: tmpGeminiDir,
    childEnv,
    tmpGeminiDir,
    spawnFn,
    timeoutMs,
    exitWaitMs,
    platform,
    taskkillFn,
    execFileFn,
    rmSyncFn,
    verifySession: ({ rpc, sessionId, initialOptions, timeoutMs: effTimeout }) =>
      applyAndVerifyAcpProbeOptions({
        rpc,
        sessionId,
        initialOptions,
        model,
        effort,
        mode,
        timeoutMs: effTimeout,
      }),
    buildNoSessionOutcome: () => ({
      ok: false,
      code: 'PROBE_NO_SESSION',
      requested: { model, effort, mode: mode ?? null },
      observed: null,
      actual: null,
      message: 'ACP session/new 未返回有效 sessionId。',
    }),
    buildErrorOutcome: (err) => ({
      ok: false,
      code: 'PROBE_FAILED',
      requested: { model, effort, mode: mode ?? null },
      observed: null,
      actual: null,
      message: `探针执行失败：${sanitizeProbeErrorText(err?.message)}`,
    }),
    decorateOutcome: (outcome, { probeOk, cleanupOk }) => ({
      ...outcome,
      probeOk,
      cleanupOk,
      ok: Boolean(probeOk && cleanupOk),
    }),
  });
}

const MAX_GPT_MODEL_PAGES = 20;
const MAX_SUPPORTED_EFFORTS_PROJECTED = 32;

function isExplicitExitedCloseResult(closeRes) {
  return Boolean(closeRes && typeof closeRes === 'object' && closeRes.exited === true && closeRes.ok !== false);
}

function extractSupportedReasoningEfforts(modelEntry) {
  if (!Array.isArray(modelEntry?.supportedReasoningEfforts)) {
    return { all: [], projected: [] };
  }
  const all = [];
  const seen = new Set();
  for (const item of modelEntry.supportedReasoningEfforts) {
    const rawEffort = item && typeof item === 'object' ? item.reasoningEffort : null;
    if (typeof rawEffort === 'string' && isValidGptWorkerEffort(rawEffort) && !seen.has(rawEffort)) {
      seen.add(rawEffort);
      all.push(rawEffort);
    }
  }
  return {
    all,
    projected: all.slice(0, MAX_SUPPORTED_EFFORTS_PROJECTED),
  };
}

function createGptRpcBudgetRunner({ rpcDeadline, safeTimeoutMs, clock, onTimeout }) {
  return (fn, stage) => {
    const rem = Math.max(0, rpcDeadline - clock());
    if (rem <= 0) {
      onTimeout();
      const err = new Error(`GPT 探针超时 (${safeTimeoutMs}ms): ${stage}`);
      err.code = 'ETIMEDOUT';
      return Promise.reject(err);
    }
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        const err = new Error(`GPT 探针超时 (${safeTimeoutMs}ms): ${stage}`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, rem);
    });
    return Promise.race([Promise.resolve().then(() => fn(rem)), timeoutPromise]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };
}

async function listGptModelsPaginated({ conn, withRpcBudget, maxPages = MAX_GPT_MODEL_PAGES }) {
  const models = [];
  let cursor = undefined;
  const seenCursors = new Set();
  let pages = 0;
  while (true) {
    if (pages >= maxPages) {
      return {
        models,
        listError: {
          code: 'MODEL_LIST_LIMIT',
          message: `Codex model/list 分页超过上限（${maxPages} 页），未能完整核验。`,
        },
      };
    }
    const listRes = await withRpcBudget(
      (rem) => conn.request('model/list', cursor ? { cursor } : {}, rem),
      'model/list',
    );
    pages += 1;
    if (!Array.isArray(listRes?.data)) {
      return {
        models,
        listError: {
          code: 'MODEL_LIST_INVALID',
          message: 'Codex model/list 响应缺失合法 data 数组，未能完整核验。',
        },
      };
    }
    if (listRes.nextCursor !== undefined && listRes.nextCursor !== null && typeof listRes.nextCursor !== 'string') {
      return {
        models,
        listError: {
          code: 'MODEL_LIST_INVALID',
          message: 'Codex model/list 响应 nextCursor 字段非法，未能完整核验。',
        },
      };
    }
    models.push(...listRes.data);
    const nextCursor = pickNonEmptyString(listRes?.nextCursor);
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) {
      return {
        models,
        listError: {
          code: 'MODEL_LIST_CURSOR_LOOP',
          message: 'Codex model/list 分页游标出现重复循环，未能完整核验。',
        },
      };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { models, listError: null };
}

async function evaluateGptModelAndEffort({ normModel, normEffort, models, conn, withRpcBudget, tmpProbeDir }) {
  if (normModel !== null) {
    const entry = models.find((m) => m?.model === normModel) || null;
    if (!entry) {
      return {
        ok: false,
        code: 'MODEL_UNSUPPORTED',
        requested: { model: normModel, effort: normEffort },
        actual: { model: null, effort: null, modelCount: models.length },
        message: `Codex model/list 中未匹配到模型：${normModel}（仅精确匹配 data[].model）。`,
      };
    }
    const { all: allSupportedEfforts, projected: supportedEfforts } = extractSupportedReasoningEfforts(entry);
    if (normEffort !== null && !allSupportedEfforts.includes(normEffort)) {
      return {
        ok: false,
        code: 'EFFORT_UNSUPPORTED',
        requested: { model: normModel, effort: normEffort },
        actual: {
          model: entry.model,
          effort: null,
          supportedEfforts,
          modelCount: models.length,
        },
        message: `模型 ${entry.model} 不支持推理强度：${normEffort}（支持：${supportedEfforts.join(', ') || '无'}）。`,
      };
    }
    return {
      ok: true,
      code: 'OK',
      requested: { model: normModel, effort: normEffort },
      actual: {
        model: entry.model,
        effort: normEffort,
        supportedEfforts,
        modelCount: models.length,
      },
      message: normEffort !== null
        ? `GPT 探针通过：${entry.model} / ${normEffort}`
        : `GPT 探针通过：${entry.model}（推理强度继承 Codex 默认）`,
    };
  }

  if (normEffort !== null) {
    // 仅配 effort 时必须通过 ephemeral: true 的 thread/start 读取真实继承模型，严禁盲信 model/list.isDefault
    const startRes = await withRpcBudget(
      (rem) => conn.request('thread/start', { ephemeral: true, cwd: tmpProbeDir }, rem),
      'thread/start',
    );
    const returnedEphemeral =
      typeof startRes?.thread?.ephemeral === 'boolean'
        ? startRes.thread.ephemeral
        : typeof startRes?.ephemeral === 'boolean'
          ? startRes.ephemeral
          : null;
    if (returnedEphemeral === false) {
      return {
        ok: false,
        code: 'EPHEMERAL_UNSUPPORTED',
        requested: { model: null, effort: normEffort },
        actual: { model: null, effort: null, modelCount: models.length },
        message: 'Codex 拒绝 ephemeral=true 临时探测线程，已停止核验。',
      };
    }
    const inheritedModel =
      typeof startRes?.model === 'string' && startRes.model.length > 0
        ? (isValidWorkerModelSlug(startRes.model) ? startRes.model : null)
        : (typeof startRes?.thread?.model === 'string' && isValidWorkerModelSlug(startRes.thread.model)
          ? startRes.thread.model
          : null);
    if (!inheritedModel) {
      return {
        ok: false,
        code: 'INHERITED_MODEL_MISSING',
        requested: { model: null, effort: normEffort },
        actual: { model: null, effort: null, inheritedModel: null, modelCount: models.length },
        message: '临时 thread/start 未返回真实继承模型，无法核验推理强度兼容性。',
      };
    }
    const entry = models.find((m) => m?.model === inheritedModel) || null;
    if (!entry) {
      return {
        ok: false,
        code: 'MODEL_UNSUPPORTED',
        requested: { model: null, effort: normEffort },
        actual: { model: inheritedModel, effort: null, inheritedModel, modelCount: models.length },
        message: `真实继承模型 ${inheritedModel} 未出现在 model/list 中，无法核验推理强度兼容性。`,
      };
    }
    const { all: allSupportedEfforts, projected: supportedEfforts } = extractSupportedReasoningEfforts(entry);
    if (!allSupportedEfforts.includes(normEffort)) {
      return {
        ok: false,
        code: 'EFFORT_UNSUPPORTED',
        requested: { model: null, effort: normEffort },
        actual: {
          model: inheritedModel,
          effort: null,
          inheritedModel,
          supportedEfforts,
          modelCount: models.length,
        },
        message: `真实继承模型 ${inheritedModel} 不支持推理强度：${normEffort}（支持：${supportedEfforts.join(', ') || '无'}）。`,
      };
    }
    return {
      ok: true,
      code: 'OK',
      requested: { model: null, effort: normEffort },
      actual: {
        model: inheritedModel,
        effort: normEffort,
        inheritedModel,
        supportedEfforts,
        modelCount: models.length,
      },
      message: `GPT 探针通过：默认模型 ${inheritedModel} 支持推理强度 ${normEffort}`,
    };
  }

  return {
    ok: true,
    code: 'OK',
    requested: { model: null, effort: null },
    actual: { model: null, effort: null, modelCount: models.length },
    message: `GPT 探针通过：Codex 可用且 model/list 返回 ${models.length} 个模型（模型与推理强度均继承 Codex 默认）`,
  };
}

async function awaitConnCloseWithin(targetConn, budgetMs) {
  if (!targetConn || typeof targetConn.close !== 'function') {
    return false;
  }
  const closePromise = Promise.resolve().then(() => targetConn.close());
  closePromise.catch(() => {});
  if (budgetMs <= 0) {
    return false;
  }
  let closeTimer = null;
  try {
    const closeRes = await Promise.race([
      closePromise,
      new Promise((resolve) => {
        closeTimer = setTimeout(() => resolve({ ok: false, exited: false, reason: 'close_timeout' }), budgetMs);
      }),
    ]);
    return isExplicitExitedCloseResult(closeRes);
  } catch {
    return false;
  } finally {
    if (closeTimer !== null) clearTimeout(closeTimer);
  }
}

async function closeGptProbeConnection({ conn, connPromise, deadline, clock }) {
  if (conn) {
    return awaitConnCloseWithin(conn, Math.max(0, deadline - clock()));
  }
  if (!connPromise) {
    return true;
  }
  // 迟到连接仍在建立：在剩余关闭预算内等待其落地并确认退出，否则诚实标记 cleanupOk=false。
  const waitLateBudgetMs = Math.max(0, deadline - clock());
  let lateSettled = false;
  let lateTimedOut = false;
  const lateCloseGuard = connPromise.then((lateConn) => {
    if (lateTimedOut && lateConn) {
      return Promise.resolve(lateConn.close?.()).catch(() => {});
    }
    return undefined;
  }).catch(() => {});

  let cleanupOk = false;
  if (waitLateBudgetMs > 0) {
    let lateTimer = null;
    const raceRes = await Promise.race([
      connPromise.then(
        (lateConn) => { lateSettled = true; return { ok: true, lateConn }; },
        () => { lateSettled = true; return { ok: false, lateConn: null }; },
      ),
      new Promise((resolve) => {
        lateTimer = setTimeout(() => {
          lateTimedOut = true;
          resolve({ ok: false, timedOut: true, lateConn: null });
        }, waitLateBudgetMs);
      }),
    ]);
    if (lateTimer !== null) clearTimeout(lateTimer);
    if (raceRes?.timedOut) {
      cleanupOk = false;
    } else if (raceRes?.lateConn) {
      cleanupOk = await awaitConnCloseWithin(raceRes.lateConn, Math.max(0, deadline - clock()));
    } else if (lateSettled && raceRes?.ok === false) {
      cleanupOk = true;
    }
  } else {
    lateTimedOut = true;
    cleanupOk = false;
  }
  void lateCloseGuard;
  return cleanupOk;
}

/**
 * 零提示词 GPT（codex-gpt）协议探针：
 * initialize(experimentalApi:true) → initialized → account/read({refreshToken:false}) → 分页 model/list
 * （仅配 effort 时经 ephemeral:true 的 thread/start 读取真实继承模型，绝不盲信 model/list.isDefault）；
 * 严禁发送 turn/start，零敏感明文输出，有界关闭并核实进程退出。
 */
export async function probeGptWorkerConfig({
  model = null,
  effort = null,
  codexExe,
  connectFn = connectCodexStdio,
  findExe = findCodexExe,
  env = process.env,
  timeoutMs = 15_000,
  closeGraceMs = 1_500,
  killWaitMs = 1_500,
  rmSyncFn = fs.rmSync,
  clock = () => Date.now(),
} = {}) {
  const normModel = model === undefined || model === null ? null : model;
  const normEffort = effort === undefined || effort === null ? null : effort;
  if (normModel !== null && !isValidWorkerModelSlug(normModel)) {
    throw new CtlError('USAGE', `GPT 探针 model slug 非法：${String(normModel)}`);
  }
  if (normEffort !== null && !isValidGptWorkerEffort(normEffort)) {
    throw new CtlError('USAGE', `GPT 探针 effort 格式非法：${String(normEffort)}`);
  }

  const effectiveExe = codexExe === undefined ? await findExe({ env }) : codexExe;
  if (!effectiveExe) {
    return {
      ok: false,
      code: 'CODEX_UNAVAILABLE',
      requested: { model: normModel, effort: normEffort },
      observed: null,
      actual: null,
      message: '未能定位本机 codex 可执行文件，可通过环境变量 CODEX_EXE 指定路径。',
      probeOk: false,
      cleanupOk: true,
    };
  }

  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 15_000;
  const deadline = clock() + safeTimeoutMs;
  const closeReserveMs = Math.min(2_000, Math.floor(safeTimeoutMs * 0.25));
  const rpcDeadline = deadline - closeReserveMs;
  const tmpProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-gpt-probe-'));
  let conn = null;
  let connPromise = null;
  let timedOut = false;

  const withRpcBudget = createGptRpcBudgetRunner({
    rpcDeadline,
    safeTimeoutMs,
    clock,
    onTimeout: () => { timedOut = true; },
  });

  let outcome;
  try {
    const closePhaseMs = Math.max(10, Math.floor(closeReserveMs * 0.45));
    connPromise = Promise.resolve().then(() =>
      connectFn({
        exe: effectiveExe,
        cwd: tmpProbeDir,
        env,
        rpcTimeoutMs: Math.max(500, safeTimeoutMs - closeReserveMs),
        closeGraceMs: Math.min(closeGraceMs, closePhaseMs),
        killWaitMs: Math.min(killWaitMs, closePhaseMs),
      }),
    );
    conn = await withRpcBudget(() => connPromise, 'connect');
    conn.onRequest?.(rejectHeadlessServerRequest);

    await withRpcBudget(
      (rem) =>
        conn.request(
          'initialize',
          {
            clientInfo: { name: 'agy-overseer-probe', version: OVERSEER_VERSION },
            capabilities: { experimentalApi: true },
          },
          rem,
        ),
      'initialize',
    );
    conn.notify?.('initialized');

    const accountRes = await withRpcBudget(
      (rem) => conn.request('account/read', { refreshToken: false }, rem),
      'account/read',
    );
    if (accountRes?.requiresOpenaiAuth === true && (accountRes?.account === null || accountRes?.account === undefined)) {
      outcome = {
        ok: false,
        code: 'AUTH_REQUIRED',
        requested: { model: normModel, effort: normEffort },
        actual: null,
        message: 'Codex 未登录 OpenAI 账号（requiresOpenaiAuth=true 且 account 为空），请先登录 Codex 后重试。',
      };
    } else {
      const { models, listError } = await listGptModelsPaginated({ conn, withRpcBudget });
      outcome = listError
        ? {
            ok: false,
            code: listError.code,
            requested: { model: normModel, effort: normEffort },
            actual: { model: null, effort: null, modelCount: models.length },
            message: listError.message,
          }
        : await evaluateGptModelAndEffort({ normModel, normEffort, models, conn, withRpcBudget, tmpProbeDir });
    }
  } catch (err) {
    outcome = {
      ok: false,
      code: timedOut || err?.code === 'ETIMEDOUT' ? 'PROBE_TIMEOUT' : 'PROBE_FAILED',
      requested: { model: normModel, effort: normEffort },
      actual: null,
      message: `GPT 探针执行失败：${sanitizeProbeErrorText(err?.message)}`,
    };
  }

  let cleanupOk = await closeGptProbeConnection({ conn, connPromise, deadline, clock });
  if (cleanupOk) {
    try {
      rmSyncFn(tmpProbeDir, { recursive: true, force: true });
    } catch {
      cleanupOk = false;
    }
  }

  const probeOk = Boolean(outcome?.ok);
  return {
    ...outcome,
    probeOk,
    cleanupOk,
    ok: Boolean(probeOk && cleanupOk),
  };
}
