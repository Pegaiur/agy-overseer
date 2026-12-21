// Hermes ACP 平级驱动适配器：默认继承用户 Hermes home 并注入会话级隔离变量，保留逻辑 memoryKey 互斥，支持唯一后缀匹配与审批策略对齐。
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  extractTextPreview,
} from '../shared/contract.mjs';
import { isNetworkPath } from '../shared/paths.mjs';
import { pickNonEmptyString } from '../shared/primitives.mjs';
import { getDriverCapabilities } from '../shared/workers.mjs';
import { decodeWorkspaceInputPath } from '../shared/workspace.mjs';
import { findConfigOption, flattenOptionChoices } from '../platform/acp-options.mjs';
import { resolveSpawnSpec } from '../platform/discovery.mjs';
import {
  HERMES_NOT_FOUND_REASON,
  HERMES_NOT_INSTALLED_WARNING,
  buildHermesEnv,
  probeHermesExe,
  resolveHermesChoiceValue,
  resolveHermesMemoryKey,
} from '../platform/hermes-exe.mjs';
import {
  DEFAULT_CLEANUP_BUDGET_MS,
  DEFAULT_FORCE_KILL_BUDGET_MS,
  DEFAULT_GRACEFUL_BUDGET_MS,
  DEFAULT_STOP_BUDGET_MS,
  makeStopEvidence,
  spawnManagedProcess,
} from '../platform/process-tree.mjs';
import { runAcpLifecycle } from './acp-lifecycle.mjs';
import { snapshotToolEvents } from './acp-transport.mjs';
import { wrapSourceContextSections } from './source-context.mjs';

const DRIVER_ID = 'hermes-acp';
const DEFAULT_HERMES_RPC_TIMEOUT_MS = 45_000;
const BLOCKED_REASONS = new Set([
  'interaction_unavailable',
  'start_record_failed',
  'resume_failed',
  'readonly_policy_downgrade_failed',
  HERMES_NOT_FOUND_REASON,
]);

const HERMES_EVIDENCE_LABELS = Object.freeze({
  worktree: '工作树目录',
  diff: 'Diff (diff.patch)',
  files: '变更清单 (files.json)',
  report: (workerLabel) => `${workerLabel} 报告 (report.md)`,
  directReport: (workerLabel) => `${workerLabel} 报告 (report.md)`,
  summaryFallback: (_changes, summary) => summary,
});

function extractObservedScalar(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (Object.hasOwn(obj, k) && (typeof obj[k] === 'string' || obj[k] === null)) {
      return typeof obj[k] === 'string' ? (obj[k].trim() || null) : null;
    }
  }
  return undefined;
}

/**
 * 严格从 Hermes ACP 服务端响应/更新中提取 observed 字段（未观察到一律保持 null，绝不复制 requested）。
 */
function extractHermesObserved(source, currentOptions = [], prev = null) {
  const next = {
    model: prev?.model ?? null,
    thoughtLevel: prev?.thoughtLevel ?? null,
    mode: prev?.mode ?? null,
  };
  const opts = Array.isArray(source?.configOptions) ? source.configOptions : currentOptions;
  if (Array.isArray(opts) && opts.length > 0) {
    const m = findConfigOption(opts, ['model']);
    if (m && (typeof m.currentValue === 'string' || m.currentValue === null)) {
      next.model = typeof m.currentValue === 'string' ? (m.currentValue.trim() || null) : null;
    }
    const t = findConfigOption(opts, ['reasoning_effort', 'thought_level', 'effort']);
    if (t && (typeof t.currentValue === 'string' || t.currentValue === null)) {
      next.thoughtLevel = typeof t.currentValue === 'string' ? (t.currentValue.trim() || null) : null;
    }
    const mode = findConfigOption(opts, ['edit_approval_policy', 'mode']);
    if (mode && (typeof mode.currentValue === 'string' || mode.currentValue === null)) {
      next.mode = typeof mode.currentValue === 'string' ? (mode.currentValue.trim() || null) : null;
    }
  }
  const mTop = extractObservedScalar(source, ['model']);
  if (mTop !== undefined) next.model = mTop;
  const tTop = extractObservedScalar(source, ['reasoning_effort', 'reasoningEffort', 'thought_level', 'thoughtLevel', 'effort']);
  if (tTop !== undefined) next.thoughtLevel = tTop;
  const modeTop = extractObservedScalar(source, ['edit_approval_policy', 'mode']);
  if (modeTop !== undefined) next.mode = modeTop;
  return next;
}

function buildHermesPrompt(spec, sourceContext) {
  const wrappedSource = wrapSourceContextSections(sourceContext);
  if (typeof spec.rawPrompt === 'string' && spec.rawPrompt.trim().length > 0) {
    const raw = spec.rawPrompt.trim();
    return wrappedSource ? `${wrappedSource}\n\n${raw}` : raw;
  }
  const input = spec.input || {};
  const parts = [];
  if (Array.isArray(input.scope) && input.scope.length > 0 && sourceContext?.mode !== 'case') {
    parts.push(`[参考路径] ${input.scope.join(', ')}`);
  }
  if (wrappedSource) parts.push(wrappedSource);
  parts.push(String(input.prompt || '').trim());
  return parts.join('\n\n');
}

function hasConfigDrift(requested, observed, resolved = null) {
  if (!requested || !observed) return false;
  for (const key of ['model', 'thoughtLevel', 'mode']) {
    const expected = resolved?.[key] ?? requested[key];
    if (expected !== null && expected !== undefined && observed[key] !== null && expected !== observed[key]) {
      return true;
    }
  }
  return false;
}

/**
 * 创建 Hermes ACP 平级驱动。
 */
export function createHermesAcp({
  spawnProcess = spawnManagedProcess,
  worktrees = null,
  probeExe = probeHermesExe,
  dataDir = null, // 保留签名兼容，默认不再用其新建空 HERMES_HOME
  hermesHome = null,
  baseEnv = process.env,
  acpArgs = ['acp'],
  clock = () => Date.now(),
  rpcTimeoutMs = DEFAULT_HERMES_RPC_TIMEOUT_MS,
  cancelGraceMs = DEFAULT_GRACEFUL_BUDGET_MS,
  closeGraceMs = DEFAULT_CLEANUP_BUDGET_MS,
  forceKillBudgetMs = DEFAULT_FORCE_KILL_BUDGET_MS,
  cleanupBudgetMs = DEFAULT_CLEANUP_BUDGET_MS,
  totalStopBudgetMs = DEFAULT_STOP_BUDGET_MS,
} = {}) {
  void dataDir;
  const capabilities = getDriverCapabilities(DRIVER_ID);

  async function probe() {
    const res = await Promise.resolve().then(() => probeExe({ env: baseEnv }));
    if (!res || !res.available || !res.exe) {
      return {
        id: DRIVER_ID,
        available: false,
        exe: null,
        reason: res?.reason || HERMES_NOT_FOUND_REASON,
        warnings: Array.isArray(res?.warnings) && res.warnings.length > 0
          ? [...res.warnings]
          : [HERMES_NOT_INSTALLED_WARNING],
        capabilities,
      };
    }
    return {
      id: DRIVER_ID,
      available: true,
      exe: res.exe,
      reason: null,
      warnings: [],
      capabilities,
    };
  }

  function start(spec, ctx = {}) {
    const target = spec.executionProfile && typeof spec.executionProfile === 'object' ? spec.executionProfile : {};
    const ws = spec.workspace || spec.project?.workspace || null;
    const workspaceAttach = spec.workspaceAttach && typeof spec.workspaceAttach === 'object' ? spec.workspaceAttach : null;
    const isolation =
      ws && (ws.effectiveIsolation === 'direct' || ws.effectiveIsolation === 'worktree')
        ? ws.effectiveIsolation
        : (spec.input?.isolation === 'direct' || spec.input?.isolation === 'worktree'
            ? spec.input.isolation
            : (spec.input?.purpose === 'implement' ? 'worktree' : 'direct'));
    const isDirect = isolation === 'direct';
    const workerLabel = pickNonEmptyString(target.label, target.workerId) || 'Hermes ACP';
    const explicitMemoryScope = pickNonEmptyString(spec.memoryScope, target.memoryScope);
    const resolvedCaseId = pickNonEmptyString(spec.caseId, spec.caseContext?.caseRecord?.caseId, spec.caseContext?.caseRecord?.id);
    const memoryScope = explicitMemoryScope || (resolvedCaseId ? (capabilities.defaultMemoryScope || 'case') : 'run');
    const resumeSessionId = pickNonEmptyString(spec.resumeSessionId, spec.sessionId);
    const mcpServers = Array.isArray(spec.mcpServers)
      ? spec.mcpServers
      : (Array.isArray(spec.acp?.mcpServers) ? spec.acp.mcpServers : []);

    const explicitHermesHome = pickNonEmptyString(spec.hermesHome, spec.hermes?.hermesHome, hermesHome);
    const explicitMode = pickNonEmptyString(spec.mode, target.mode);
    // 严禁读取 spec.executionProfile.access（预设静态 workspace-write），按运行级真实 input 判定
    const isReadOnlyTask =
      spec.input?.access === 'read' ||
      (spec.input?.access !== 'write' &&
        (spec.input?.purpose === 'research' || spec.input?.purpose === 'review'));
    const isWriteTask =
      !isReadOnlyTask &&
      (spec.input?.access === 'write' || spec.input?.purpose === 'implement');
    const requestedConfig = {
      model: pickNonEmptyString(target.model),
      thoughtLevel: pickNonEmptyString(target.thoughtLevel, target.effort),
      mode: explicitMode || (isWriteTask ? 'workspace_session' : null),
      memoryScope,
    };

    return runAcpLifecycle({
      driverId: DRIVER_ID,
      driverName: 'Hermes ACP',
      errorPrefix: 'hermes',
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
      // 严格区分 requested / observed：未观察字段始终为 null，绝不把 requested 复制进 observed
      initialObservedConfig: { model: null, thoughtLevel: null, mode: null },
      extraInitialState: {
        memoryInfo: null,
        gatewayDetected: spec.hermes?.externalGateway === true,
        resolvedRequestedConfig: { model: null, thoughtLevel: null, mode: null },
        modelAmbiguous: false,
      },
      evidenceLabels: HERMES_EVIDENCE_LABELS,
      treatConfirmedNonRpcErrorAsUnknown: true,
      includeArtifactsOnMissingReport: false,
      treatUnexpectedExitAsReason: true,
      missingTerminalMessage: false,
      preStartMessageInActivity: false,
      buildBaseBinding(state) {
        return {
          ...(state.sessionId ? { sessionId: state.sessionId, acpSessionId: state.sessionId } : {}),
          requested: { ...state.requestedConfig },
          observed: { ...state.observedConfig },
          ...(state.memoryInfo
            ? {
                memoryKey: state.memoryInfo.memoryKey,
                memoryScope: state.memoryInfo.memoryScope,
                ...(state.memoryInfo.hermesHome ? { hermesHome: state.memoryInfo.hermesHome } : {}),
              }
            : {}),
          ...(state.prepared?.worktreePath ? { worktree: state.prepared.worktreePath } : {}),
          ...(state.prepared?.baseline?.commitRef ? { baselineCommit: state.prepared.baseline.commitRef } : {}),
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
      async beforePrepareWorkspace({ state, addWarning, settle, bailIfEnding, buildBaseBinding, buildPartialResult }) {
        const probeRes = await probe();
        if (bailIfEnding()) return false;
        if (!probeRes.available || !probeRes.exe) {
          for (const w of probeRes.warnings || [HERMES_NOT_INSTALLED_WARNING]) addWarning(w);
          settle({
            status: 'blocked',
            reason: probeRes.reason || HERMES_NOT_FOUND_REASON,
            preStartBlocked: true,
            activityText: '未检测到 hermes CLI，已停止启动（不静默替换驱动）',
            message: '本机未安装或未找到 hermes 可执行文件，可通过 HERMES_CLI_PATH 指定路径。',
            binding: buildBaseBinding(),
            result: { ...buildPartialResult(), stopEvidence: makeStopEvidence() },
          });
          return false;
        }

        const { memoryKey, memoryScope: resolvedScope } = resolveHermesMemoryKey({
          memoryScope,
          runId: spec.runId,
          caseId: pickNonEmptyString(spec.caseId, spec.caseContext?.caseRecord?.caseId, spec.caseContext?.caseRecord?.id),
          memberId: pickNonEmptyString(spec.memberId, target.memberId),
          projectKey: pickNonEmptyString(spec.projectKey, ws?.checkoutKey, spec.project?.projectId, spec.project?.root),
          workerId: pickNonEmptyString(target.workerId, spec.input?.profile, 'hermes-worker'),
        });
        let resolvedHermesHome = null;
        if (explicitHermesHome) {
          const decoded = decodeWorkspaceInputPath(explicitHermesHome);
          if (!decoded.ok || isNetworkPath(decoded.path)) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              `[hermes-acp] 显式 hermesHome 非法：${decoded.message || explicitHermesHome}`,
            );
          }
          resolvedHermesHome = decoded.path;
          fs.mkdirSync(resolvedHermesHome, { recursive: true });
        }
        state.memoryInfo = {
          memoryKey,
          memoryScope: resolvedScope,
          hermesHome: resolvedHermesHome,
        };
        return probeRes;
      },
      resolveSpawn({ state, prepResult: probeRes }) {
        const env = buildHermesEnv(baseEnv, state.memoryInfo?.hermesHome || null);
        const spawnSpec = resolveSpawnSpec(probeRes.exe, acpArgs, { env });
        return {
          exe: spawnSpec.exe,
          args: spawnSpec.args,
          env,
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        };
      },
      onConfigUpdate(update, st) {
        if (update.gateway === true || update.backgroundActive === true) {
          st.gatewayDetected = true;
        }
        if (
          Array.isArray(update.configOptions) ||
          Object.hasOwn(update, 'model') ||
          Object.hasOwn(update, 'reasoning_effort') ||
          Object.hasOwn(update, 'thought_level') ||
          Object.hasOwn(update, 'thoughtLevel') ||
          Object.hasOwn(update, 'effort') ||
          Object.hasOwn(update, 'reasoningEffort') ||
          Object.hasOwn(update, 'edit_approval_policy') ||
          Object.hasOwn(update, 'mode')
        ) {
          if (Array.isArray(update.configOptions)) {
            st.currentOptions = update.configOptions;
          }
          st.observedConfig = extractHermesObserved(update, st.currentOptions, st.observedConfig);
        }
      },
      onInitialized({ initRes, state }) {
        if (initRes?.agentCapabilities?.gateway === true || initRes?.agentCapabilities?.background === true) {
          state.gatewayDetected = true;
        }
        return true;
      },
      async onSessionOpened({ sessionRes, rpc, bailIfEnding, finalizeAndStop, state }) {
        if (sessionRes?.gateway === true || sessionRes?.backgroundActive === true) {
          state.gatewayDetected = true;
        }
        // 先记录服务端真实回显（保留此前已观测到的 config_option_update，未观察字段仍为 null）
        state.observedConfig = extractHermesObserved(sessionRes, state.currentOptions, state.observedConfig);
        const reqPairs = [
          ...(requestedConfig.model
            ? [{ field: 'model', keys: ['model'], value: requestedConfig.model, allowProviderSuffix: true }]
            : []),
          ...(requestedConfig.thoughtLevel
            ? [{ field: 'thoughtLevel', keys: ['reasoning_effort', 'thought_level', 'effort'], value: requestedConfig.thoughtLevel, allowProviderSuffix: false }]
            : []),
          ...(requestedConfig.mode
            ? [{ field: 'mode', keys: ['edit_approval_policy', 'mode'], value: requestedConfig.mode, allowProviderSuffix: false }]
            : []),
        ];
        for (const req of reqPairs) {
          const opt = findConfigOption(state.currentOptions, req.keys);
          if (!opt) continue;
          const choices = flattenOptionChoices(opt);
          const choiceRes = resolveHermesChoiceValue(choices, req.value, {
            allowProviderSuffix: req.allowProviderSuffix,
          });
          if (!choiceRes.ok) {
            if (choiceRes.ambiguous && req.field === 'model') {
              state.modelAmbiguous = true;
            }
            continue;
          }
          try {
            const setRes = await rpc('session/set_config_option', {
              sessionId: state.sessionId,
              configId: opt.id,
              value: choiceRes.value,
            });
            if (bailIfEnding()) return false;
            if (req.field === 'model') {
              state.resolvedRequestedConfig.model = choiceRes.value;
            }
            if (Array.isArray(setRes?.configOptions)) {
              state.currentOptions = setRes.configOptions;
            }
            state.observedConfig = extractHermesObserved(setRes, state.currentOptions, state.observedConfig);
          } catch {
            if (bailIfEnding()) return false;
          }
        }
        // 只读任务降权保护（fail-closed）：已观测到非 ask 策略时必须确认降回 ask，失败或未回读确认则阻断派发
        if (!isWriteTask && (!explicitMode || explicitMode === 'ask')) {
          const policyOpt = findConfigOption(state.currentOptions, ['edit_approval_policy']);
          const currentPolicy =
            (typeof policyOpt?.currentValue === 'string' ? policyOpt.currentValue.trim() : null) ||
            state.observedConfig.mode;
          if (policyOpt?.id === 'edit_approval_policy' && currentPolicy && currentPolicy !== 'ask') {
            const policyChoices = flattenOptionChoices(policyOpt);
            if (!policyChoices.some((c) => c?.value === 'ask')) {
              await finalizeAndStop({
                cause: 'readonly_policy_downgrade_failed',
                errorCode: 'readonly_policy_downgrade_failed',
                errorMessage: `只读任务检测到 edit_approval_policy="${currentPolicy}" 且服务端未提供 "ask" 选项，已阻断派发。`,
              });
              return false;
            }
            try {
              const resetRes = await rpc('session/set_config_option', {
                sessionId: state.sessionId,
                configId: 'edit_approval_policy',
                value: 'ask',
              });
              if (bailIfEnding()) return false;
              if (Array.isArray(resetRes?.configOptions)) {
                state.currentOptions = resetRes.configOptions;
                state.observedConfig = extractHermesObserved(resetRes, state.currentOptions, state.observedConfig);
              } else if (
                resetRes &&
                (Object.hasOwn(resetRes, 'edit_approval_policy') || Object.hasOwn(resetRes, 'mode'))
              ) {
                state.observedConfig = extractHermesObserved(resetRes, [], state.observedConfig);
              }
            } catch (downgradeErr) {
              if (bailIfEnding()) return false;
              await finalizeAndStop({
                cause: 'readonly_policy_downgrade_failed',
                errorCode: 'readonly_policy_downgrade_failed',
                errorMessage: `只读任务恢复 edit_approval_policy="ask" 失败：${downgradeErr?.message || downgradeErr}`,
              });
              return false;
            }
            if (state.observedConfig.mode !== 'ask') {
              await finalizeAndStop({
                cause: 'readonly_policy_downgrade_failed',
                errorCode: 'readonly_policy_downgrade_failed',
                errorMessage: `只读任务要求恢复 edit_approval_policy="ask"，但服务端回读仍为 "${state.observedConfig.mode ?? 'unknown'}"，已阻断派发。`,
              });
              return false;
            }
          }
        }
        return true;
      },
      buildPrompt: buildHermesPrompt,
      buildPreview: (agentText) => extractTextPreview(agentText, 180),
      beforeSettle({ state, addWarning }) {
        if (state.modelAmbiguous) {
          addWarning('model_ambiguous');
        }
        if (hasConfigDrift(state.requestedConfig, state.observedConfig, state.resolvedRequestedConfig)) {
          addWarning('config_drift');
        }
      },
      checkExtraUnknownBeforeStopProof({ state, addWarning }) {
        // 检测到 Hermes 外部 Gateway / 后台任务且未获完整终帧时，即便本地 stdio 退出也必须诚实落 unknown
        if (state.gatewayDetected && state.promptWriteState !== 'not_called') {
          addWarning('gateway_quiescence_unverified');
          return {
            status: 'unknown',
            reason: 'gateway_quiescence_unverified',
            activityText: 'Hermes 本地 stdio 已退出，但后台/Gateway 停稳状态不明，请人工核查',
            message: '检测到 Hermes Gateway 或后台执行特征，无法仅凭本地 stdio 退出证明远端任务已停稳。',
          };
        }
        return null;
      },
    });
  }

  return {
    id: DRIVER_ID,
    capabilities,
    probe,
    start,
  };
}
