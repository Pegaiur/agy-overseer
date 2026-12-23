// AGY ACP 适配器：复用公共 acp-lifecycle.mjs，无 --sandbox、best-effort 配置与诚实披露、end_turn 锁存与 8s 单调停稳。
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  resolveExecutionProfile,
  resolveStoredIsolation,
} from '../shared/contract.mjs';
import { isPlainObject, pickNonEmptyString } from '../shared/primitives.mjs';
import { findConfigOption, flattenOptionChoices, resolveAgyExe } from '../platform/agy-exe.mjs';
import { resolveSpawnSpec } from '../platform/discovery.mjs';
import { buildWorkerEnv } from '../platform/fs-security.mjs';
import {
  DEFAULT_CLEANUP_BUDGET_MS,
  DEFAULT_FORCE_KILL_BUDGET_MS,
  DEFAULT_GRACEFUL_BUDGET_MS,
  DEFAULT_STOP_BUDGET_MS,
  spawnManagedProcess,
} from '../platform/process-tree.mjs';
import { runAcpLifecycle } from './acp-lifecycle.mjs';
import {
  BLOCKED_REASONS,
  applyAgyConfigUpdate,
  buildAcpPreview,
  buildAcpWorkerLabel,
  buildAgyWireUsageSummary,
  buildPrompt,
  extractObservedAcpConfig,
  loadValidatedImages,
  recordAgyUsageUpdate,
  resolveSpecImages,
  snapshotToolEvents,
} from './agy-acp-rpc.mjs';

export { buildWorkerEnv, resolveAgyExe };

const AGY_EVIDENCE_LABELS = Object.freeze({
  worktree: '隔离工作树目录',
  diff: '完整 Diff (diff.patch)',
  files: '变更清单 (files.json)',
  report: (workerLabel) => `${workerLabel} 说明 (report.md)`,
  directReport: (workerLabel) => `${workerLabel} 报告 (report.md)`,
  summaryFallback: (changes) => `改 ${changes.changed.length} / 增 ${changes.added.length} / 删 ${changes.deleted.length} 个文件`,
});

const ALLOWED_PEER_ASK_ARGS = new Set(['to', 'question', 'refs']);

function hasModePeerFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (item === '--mode=peer') return true;
    if (item === '--mode' && args[i + 1] === 'peer') return true;
  }
  return false;
}

function hasNonEmptyCliFlagValue(args, flagName) {
  const prefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (typeof item !== 'string') continue;
    if (item.startsWith(prefix)) {
      if (item.slice(prefix.length).trim().length > 0) return true;
      continue;
    }
    if (item === flagName) {
      const next = args[i + 1];
      if (typeof next === 'string' && next.trim().length > 0 && !next.startsWith('--')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 校验 mcpServers 是否包含受控注入的合法 ovsr-peer 项（缺失任一关键参数均视为未注入，fail-closed）。
 */
export function hasValidInlinePeerMcpServer(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return false;
  return mcpServers.some((entry) => {
    if (!isPlainObject(entry) || entry.name !== 'ovsr-peer') return false;
    if (!Array.isArray(entry.args)) return false;
    return (
      hasModePeerFlag(entry.args) &&
      hasNonEmptyCliFlagValue(entry.args, '--peer-run-id') &&
      hasNonEmptyCliFlagValue(entry.args, '--peer-token')
    );
  });
}

function isAllowedAskPeerArguments(value) {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).every((key) => ALLOWED_PEER_ASK_ARGS.has(key));
}

function areAskPeerArgumentsEqual(a, b) {
  if (
    Object.hasOwn(a, 'to') !== Object.hasOwn(b, 'to') ||
    a.to !== b.to ||
    Object.hasOwn(a, 'question') !== Object.hasOwn(b, 'question') ||
    a.question !== b.question ||
    Object.hasOwn(a, 'refs') !== Object.hasOwn(b, 'refs')
  ) {
    return false;
  }
  if (Object.hasOwn(a, 'refs')) {
    return JSON.stringify(a.refs) === JSON.stringify(b.refs);
  }
  return true;
}

/**
 * 严格匹配注入的 ovsr-peer / ask_peer 权限请求（严禁按 title 子串放行，任一项不符立即 fail-closed）。
 */
export function approveInlinePeerAskPermission({ toolCall, options } = {}) {
  if (!isPlainObject(toolCall)) return false;
  if (toolCall.name !== 'call_mcp_tool') return false;
  const rawInput = toolCall.rawInput;
  if (!isPlainObject(rawInput)) return false;
  if (rawInput.ServerName !== 'ovsr-peer' || rawInput.ToolName !== 'ask_peer') return false;
  if (!isAllowedAskPeerArguments(rawInput.Arguments)) return false;
  if (toolCall.args !== undefined) {
    if (!isPlainObject(toolCall.args)) return false;
    if (toolCall.args.ServerName !== 'ovsr-peer' || toolCall.args.ToolName !== 'ask_peer') return false;
    if (toolCall.args.Arguments !== undefined) {
      if (!isAllowedAskPeerArguments(toolCall.args.Arguments)) return false;
      if (!areAskPeerArgumentsEqual(toolCall.args.Arguments, rawInput.Arguments)) return false;
    }
  }
  if (!Array.isArray(options)) return false;
  return options.some(
    (o) => isPlainObject(o) && o.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId.trim().length > 0,
  );
}

/**
 * 创建 AGY ACP 适配器（默认接入 src/platform/process-tree.mjs 的 spawnManagedProcess）。
 */
export function createAgyAcp({
  spawnProcess = spawnManagedProcess,
  worktrees,
  resolveExe = resolveAgyExe,
  clock = () => Date.now(),
  rpcTimeoutMs = 15_000,
  cancelGraceMs = DEFAULT_GRACEFUL_BUDGET_MS,
  closeGraceMs = DEFAULT_CLEANUP_BUDGET_MS,
  forceKillBudgetMs = DEFAULT_FORCE_KILL_BUDGET_MS,
  cleanupBudgetMs = DEFAULT_CLEANUP_BUDGET_MS,
  totalStopBudgetMs = DEFAULT_STOP_BUDGET_MS,
} = {}) {
  if (typeof spawnProcess !== 'function') throw new Error('[agy-acp] 缺少必须的 spawnProcess 依赖。');
  if (!worktrees) throw new Error('[agy-acp] 缺少必须的 worktrees 依赖。');

  function getCachedExe() {
    return Promise.resolve().then(() => resolveExe());
  }

  function start(spec, ctx) {
    const target = { ...(spec.executionProfile || resolveExecutionProfile(spec.input)) };
    const ws = spec.workspace || spec.project?.workspace || null;
    const workspaceAttach = spec.workspaceAttach && typeof spec.workspaceAttach === 'object' ? spec.workspaceAttach : null;
    const isolation =
      ws && (ws.effectiveIsolation === 'direct' || ws.effectiveIsolation === 'worktree')
        ? ws.effectiveIsolation
        : resolveStoredIsolation(spec.input);
    const isDirect = isolation === 'direct';
    const salonAcp = spec.salonAcp && typeof spec.salonAcp === 'object' ? spec.salonAcp : null;
    const explicitSessionDir = pickNonEmptyString(spec.sessionDir, salonAcp?.geminiDir);
    const resumeSessionId = pickNonEmptyString(salonAcp?.sessionId, spec.resumeSessionId, spec.sessionId);
    const keepSessionDir = spec.keepSessionDir === true || salonAcp?.keepGeminiDir === true;
    const requireExistingSessionDir =
      spec.requireExistingSessionDir === true || salonAcp?.requireExistingDir === true || Boolean(resumeSessionId);
    const explicitSessionKey = pickNonEmptyString(spec.sessionKey);
    const safeSessionMeta = isPlainObject(spec.sessionMeta)
      ? Object.fromEntries(
          Object.entries(spec.sessionMeta).filter(
            ([k, v]) =>
              v !== undefined &&
              k !== 'sessionKey' &&
              k !== 'sessionId' &&
              k !== 'acpSessionId' &&
              k !== 'sessionDir' &&
              k !== 'sessionResumed' &&
              k !== 'deliveredSourceRunId' &&
              k !== 'deliveredSourceMode',
          ),
        )
      : null;
    const mcpServers = Array.isArray(spec.mcpServers)
      ? spec.mcpServers
      : (Array.isArray(spec.acp?.mcpServers) ? spec.acp.mcpServers : []);
    const workerLabel = buildAcpWorkerLabel(target);
    const requestedMode = typeof target.mode === 'string' && target.mode.trim() ? target.mode.trim() : 'auto';
    const requestedConfig = {
      model: typeof target.model === 'string' && target.model.trim() ? target.model.trim() : null,
      thoughtLevel: typeof target.thoughtLevel === 'string' && target.thoughtLevel.trim() ? target.thoughtLevel.trim() : null,
      mode: requestedMode,
    };
    const expectedConfig = [
      ...(requestedConfig.model ? [{ id: 'model', value: requestedConfig.model }] : []),
      ...(requestedConfig.thoughtLevel ? [{ id: 'thought_level', value: requestedConfig.thoughtLevel }] : []),
      ...(requestedConfig.mode ? [{ id: 'mode', value: requestedConfig.mode }] : []),
    ];

    return runAcpLifecycle({
      driverId: 'agy-acp',
      driverName: 'ACP',
      errorPrefix: 'acp',
      blockedReasons: BLOCKED_REASONS,
      spec,
      ctx,
      worktrees,
      spawnProcess,
      clock,
      rpcTimeoutMs,
      cancelGraceMs,
      closeGraceMs,
      forceKillBudgetMs,
      cleanupBudgetMs,
      totalStopBudgetMs,
      workerLabel,
      isDirect,
      workspaceAttach,
      ws,
      resumeSessionId,
      mcpServers,
      requestedConfig,
      initialObservedConfig: null,
      extraInitialState: {
        ownedGeminiDir: null,
        validatedImages: [],
        afterToolIndex: null,
        failedPlannedWorktreePath: null,
        failedBaselineCommit: null,
      },
      evidenceLabels: AGY_EVIDENCE_LABELS,
      treatConfirmedNonRpcErrorAsUnknown: false,
      includeArtifactsOnMissingReport: true,
      treatUnexpectedExitAsReason: false,
      missingTerminalMessage: true,
      preStartMessageInActivity: true,
      startedActivityText: isDirect
        ? `${workerLabel} 正在主工作区中执行…`
        : `${workerLabel} 正在隔离工作树中执行…`,
      buildBaseBinding(state, { includeWorktreeLifecycle = false } = {}) {
        const observed = state.observedConfig;
        const persistentSessionDir = keepSessionDir ? (state.ownedGeminiDir || explicitSessionDir) : null;
        return {
          ...(safeSessionMeta && Object.keys(safeSessionMeta).length > 0 ? safeSessionMeta : {}),
          ...(persistentSessionDir ? { sessionDir: persistentSessionDir } : {}),
          ...(state.deliveredSourceRunId
            ? {
                deliveredSourceRunId: state.deliveredSourceRunId,
                ...(state.deliveredSourceMode ? { deliveredSourceMode: state.deliveredSourceMode } : {}),
              }
            : {}),
          // P0-1：仅在获得 state.sessionId 后与 acpSessionId 成对回显 sessionKey，避免提前写入导致结算差量过滤掉锁键
          ...(state.sessionId
            ? {
                sessionId: state.sessionId,
                acpSessionId: state.sessionId,
                sessionResumed: state.sessionResumed === true,
                ...(explicitSessionKey ? { sessionKey: explicitSessionKey } : {}),
              }
            : {}),
          ...(state.requestedConfig ? { requested: state.requestedConfig } : {}),
          ...(observed ? { observed } : {}),
          ...(typeof observed?.model === 'string' ? { model: observed.model } : {}),
          ...(typeof observed?.thoughtLevel === 'string' ? { thoughtLevel: observed.thoughtLevel } : {}),
          ...(typeof observed?.mode === 'string' ? { mode: observed.mode } : {}),
          ...(state.prepared?.worktreePath ? { worktree: state.prepared.worktreePath } : {}),
          ...(state.prepared?.baseline?.commitRef ? { baselineCommit: state.prepared.baseline.commitRef } : {}),
          ...(Array.isArray(state.prepared?.baseline?.dirtyFiles) ? { dirtyFiles: state.prepared.baseline.dirtyFiles } : {}),
          ...(!state.prepared?.worktreePath && state.failedPlannedWorktreePath && ws
            ? {
                workspace: {
                  ...ws,
                  plannedWorktreePath: state.failedPlannedWorktreePath,
                  ...(state.failedBaselineCommit ? { plannedBaselineCommit: state.failedBaselineCommit } : {}),
                },
              }
            : {}),
          ...(includeWorktreeLifecycle && !isDirect && !salonAcp && !state.attachedWorkspace && state.prepared?.worktreeLifecycle
            ? { worktreeLifecycle: state.prepared.worktreeLifecycle }
            : {}),
        };
      },
      buildPartialResult(_state, { warnings, toolEvents }, { changes = null } = {}) {
        const partial = {};
        if (changes) {
          partial.changed = changes.changed;
          partial.added = changes.added;
          partial.deleted = changes.deleted;
          partial.outOfScope = Array.isArray(changes.outOfScope) ? changes.outOfScope : [];
        }
        if (warnings.length > 0) partial.warnings = [...warnings];
        if (toolEvents.length > 0) partial.toolEvents = snapshotToolEvents(toolEvents);
        return partial;
      },
      onCleanupResources({ state, stopVerified, recordNotice, reportProgress }) {
        if (!state.ownedGeminiDir || keepSessionDir) return null;
        if (state.proc && state.proc.hasSpawned?.() && stopVerified !== true) {
          const notice = `进程树停稳证据不足，已保留隔离目录：${state.ownedGeminiDir}`;
          if (recordNotice) reportProgress('进程树停稳未确认，保留隔离目录', notice, 'notice', { force: true });
          return notice;
        }
        const dirToClean = state.ownedGeminiDir;
        try {
          worktrees.cleanupIsolatedGeminiDir(dirToClean);
          state.ownedGeminiDir = null;
        } catch (err) {
          const notice = `隔离目录清理失败，已保留：${dirToClean}（${err?.message || 'unknown'}）`;
          if (recordNotice) reportProgress('隔离目录清理失败，请人工核查', notice, 'notice', { force: true });
          return notice;
        }
        return null;
      },
      async afterPrepareWorkspace({ state, addWarning, reportProgress, bailIfEnding, finalizeAndStop, buildBaseBinding }) {
        if (explicitSessionDir) {
          let dirStat = null;
          let dirErr = null;
          try {
            dirStat = fs.statSync(explicitSessionDir);
          } catch (err) {
            dirErr = err;
          }
          if (!dirStat || !dirStat.isDirectory()) {
            const missing = dirErr?.code === 'ENOENT';
            if (requireExistingSessionDir) {
              await finalizeAndStop({
                cause: 'resume_failed',
                errorCode: 'resume_failed',
                errorMessage: missing
                  ? '持久隔离目录已缺失，ACP 续聊现场丢失，拒绝静默重建空目录。'
                  : '持久隔离目录不可用或非目录。',
              });
              return false;
            }
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              missing
                ? '沙龙持久隔离目录不存在，请先由 worktrees.ensureSalonGeminiDir / ensureMemberSessionDir 创建。'
                : '沙龙持久隔离目录不可用或非目录。',
            );
          }
          state.ownedGeminiDir = explicitSessionDir;
        } else if (typeof worktrees.createIsolatedGeminiDir === 'function') {
          state.ownedGeminiDir = worktrees.createIsolatedGeminiDir(spec.runId);
        } else {
          throw new Error('[agy-acp] worktrees 缺少 createIsolatedGeminiDir 能力');
        }

        if (bailIfEnding()) return false;
        ctx.assertCurrent();

        state.workspaceDir = state.attachedWorkspace
          ? (state.prepared.worktreeCwd || state.prepared.worktreePath)
          : (isDirect
              ? state.prepared.directRoot
              : (state.prepared.worktreeCwd || state.prepared.worktreePath));
        if (!isDirect && !state.attachedWorkspace && Array.isArray(state.prepared.dirtyScopedFiles) && state.prepared.dirtyScopedFiles.length > 0) {
          addWarning('dirty_baseline');
          reportProgress(
            '主工作区存在未提交改动，已基于当前 HEAD 创建隔离工作树',
            `主工作区存在 ${state.prepared.dirtyScopedFiles.length} 项未提交改动（脏基线），隔离工作树基于当前 HEAD 创建`,
            'notice',
            { force: true },
          );
        }

        await ctx.record({
          type: 'bound',
          binding: buildBaseBinding({ includeWorktreeLifecycle: !isDirect && !salonAcp && !state.attachedWorkspace }),
          activityText: `${workerLabel} 执行目录已就绪，正在启动 ACP…`,
          message: state.attachedWorkspace
            ? `已重挂既有工作树 ${state.workspaceDir}`
            : (isDirect
                ? `已校验主工作区目录 ${state.workspaceDir}`
                : `已创建隔离工作树 ${state.workspaceDir}`),
        });
        return !bailIfEnding();
      },
      async resolveSpawn({ state }) {
        const exe = await getCachedExe();
        const acpArgs = [
          'acp',
          '--process-per-session',
          '--include-default-customizations=false',
          '--disable-telemetry',
          '--gemini-dir',
          state.ownedGeminiDir,
        ];
        const spawnSpec = resolveSpawnSpec(exe, acpArgs);
        return {
          exe: spawnSpec.exe,
          args: spawnSpec.args,
          env: buildWorkerEnv(process.env),
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        };
      },
      onConfigUpdate: applyAgyConfigUpdate,
      onSessionUpdate: recordAgyUsageUpdate,
      buildUsageSummary: buildAgyWireUsageSummary,
      approvePermission: hasValidInlinePeerMcpServer(mcpServers) ? approveInlinePeerAskPermission : null,
      async onInitialized({ initRes, finalizeAndStop, state }) {
        let imageBlocks = [];
        const specImages = resolveSpecImages(spec);
        if (specImages.length > 0) {
          if (initRes?.agentCapabilities?.promptCapabilities?.image !== true) {
            await finalizeAndStop({ cause: 'image_unsupported' });
            return null;
          }
          try {
            const loaded = await loadValidatedImages(specImages, state.workspaceDir || spec.project?.root);
            imageBlocks = loaded.blocks;
            state.validatedImages = loaded.validatedImages;
          } catch {
            await finalizeAndStop({ cause: 'invalid_image' });
            return null;
          }
        }
        return { imageBlocks };
      },
      async onSessionOpened({ rpc, bailIfEnding, state }) {
        for (const req of expectedConfig) {
          if (typeof req?.value !== 'string' || !req.value) continue;
          const opt = findConfigOption(state.currentOptions, req.id);
          if (!opt) continue;
          const choices = flattenOptionChoices(opt);
          if (choices.length > 0 && !choices.some((c) => c?.value === req.value)) continue;
          try {
            const setRes = await rpc('session/set_config_option', {
              sessionId: state.sessionId,
              configId: opt.id,
              value: req.value,
            });
            if (bailIfEnding()) return false;
            if (Array.isArray(setRes?.configOptions)) {
              state.currentOptions = setRes.configOptions;
            }
          } catch {
            // best-effort：失败仅诚实披露 observed，绝不硬阻断
            if (bailIfEnding()) return false;
          }
        }
        state.requestedConfig = {
          model: requestedConfig.model ?? null,
          thoughtLevel: requestedConfig.thoughtLevel ?? null,
          mode: requestedConfig.mode ?? null,
        };
        state.observedConfig = extractObservedAcpConfig(state.currentOptions);
        return true;
      },
      buildPrompt,
      buildPreview: (_agentText, agentTextChunks, afterToolIndex) =>
        buildAcpPreview(agentTextChunks, afterToolIndex, 180),
      formatForcedStop({ isDirect: directMode, firstCause, killExit }) {
        return {
          activityText: directMode
            ? '已强停进程树，主工作区可能残留未完成改动，请核查'
            : '已强停进程树，工作树状态待检查',
          message: directMode
            ? `已强停进程树（首因：${firstCause || 'forced_stop'}，killExit=${String(killExit)}），主工作区可能残留未完成改动，请核查。`
            : `已强停进程树（首因：${firstCause || 'forced_stop'}，killExit=${String(killExit)}），请打开工作树核查改动。`,
        };
      },
      onStartError(err, state) {
        if (typeof err?.plannedWorktreePath === 'string' && err.plannedWorktreePath.trim()) {
          state.failedPlannedWorktreePath = err.plannedWorktreePath.trim();
        }
        if (typeof err?.baselineCommit === 'string' && err.baselineCommit.trim()) {
          state.failedBaselineCommit = err.baselineCommit.trim();
        }
      },
    });
  }

  return { start };
}
