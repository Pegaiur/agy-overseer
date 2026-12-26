// packages/drivers/src/hermes-acp.ts — hermes-acp 真实驱动（复用公共 ACP 底座、继承 home + 隔离变量、memoryKey 4 域与 Gateway 静默护栏）

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import {
  ContractError,
  type DeliveredContextMetadata,
  type DriverProbeResult,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  buildHermesWorkerEnv,
  classifyProbeStopError,
  foldPathKey,
  probeHermesCli,
  probeWorkspace,
  realpathSafe,
  resolveHermesExecutable,
  resolveHermesMemoryKey,
  type HermesProbeExecutor,
  type ProbeStopInfo,
} from '@ovsr/platform';
import { startAcpLifecycle } from './acp-lifecycle.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import { spawnAgyProcess } from './agy-acp.ts';
import {
  DEFAULT_HERMES_RPC_TIMEOUT_MS,
  HERMES_ACP_ARGS,
  assertHermesReadonlyPolicyBeforePrompt,
  detectHermesGatewayEvidence,
  isHermesReadonlyTask,
  negotiateHermesSessionConfig,
  type HermesConfigNegotiationResult,
} from './hermes-acp-helpers.ts';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import {
  assembleAgyPromptText,
  normalizeEntryPaths,
  resolveUnifiedContext,
  wrapSourceContextSections,
  type SourceRunRecordLike,
} from './source-context.ts';
import type { DriverAdapter, DriverRunHandle } from './types.ts';

export interface HermesSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

export interface HermesAcpDriverOptions {
  readonly executable?: string;
  readonly hermesHome?: string;
  readonly resolveExe?: (opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void }) => string | null;
  readonly execProbe?: HermesProbeExecutor;
  readonly probeTimeoutMs?: number;
  readonly homeDir?: string;
  readonly commonPaths?: readonly string[];
  readonly buildSpawnSpec?: (params: {
    readonly defaultCommand: string;
    readonly defaultArgs: readonly string[];
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly context: DriverStartContextPort;
  }) => HermesSpawnSpec;
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Record<string, string>; readonly windowsHide: boolean },
  ) => ChildProcess;
  readonly resolveSourceRun?: (sourceRunId: string) => SourceRunRecordLike | null;
  readonly rpcTimeoutMs?: number;
  readonly stopBudgetMs?: number;
  readonly now?: () => number;
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function createImmediateBlockedHandle(
  runId: string,
  outcome: DriverRunOutcomePort,
): DriverRunHandlePort {
  const settled = Promise.resolve(outcome);
  const evidence = outcome.stopEvidence ?? createUnstartedStopEvidence();
  return {
    runId,
    capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],
    endTurnReceived: false,
    async stop(): Promise<StopEvidence | null> {
      return evidence;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return settled;
    },
  };
}

function extractStringEnv(
  raw: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export function createHermesAcpDriver(options: HermesAcpDriverOptions = {}): DriverAdapter {
  const platform = options.platform ?? process.platform;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_HERMES_RPC_TIMEOUT_MS;
  const stringEnv = extractStringEnv(options.baseEnv);

  const resolveExeFn = (opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void }): string | null => {
    if (options.resolveExe) return options.resolveExe(opts);
    if (options.executable) return options.executable;
    return resolveHermesExecutable({
      env: stringEnv,
      platform,
      homeDir: options.homeDir,
      commonPaths: options.commonPaths,
      onTimeout: opts?.onTimeout,
    });
  };

  const spawnFn =
    options.spawnFn ??
    ((cmd, args, opts) =>
      spawnAgyProcess(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: opts.windowsHide,
        platform,
      }));

  return {
    id: 'hermes-acp',
    label: 'Hermes ACP',
    transport: 'acp',
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],

    async probe(probeOptions): Promise<DriverProbeResult> {
      const cliProbe = await probeHermesCli({
        env: stringEnv,
        platform,
        homeDir: options.homeDir,
        commonPaths: options.commonPaths,
        timeoutMs: probeOptions?.timeoutMs ?? options.probeTimeoutMs,
        resolveExe: (opts) => resolveExeFn(opts),
        execProbe: options.execProbe,
      });

      return {
        id: 'hermes-acp',
        available: cliProbe.available,
        reason: cliProbe.reason,
        warnings: cliProbe.warnings,
        capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],
        ...(cliProbe.exe ? { exe: cliProbe.exe } : {}),
      };
    },

    async start(context: DriverStartContextPort): Promise<DriverRunHandle> {
      const workspaceDir = context.worktree?.worktreeCwd ?? context.cwd ?? process.cwd();

      // 1. 解析统一来源上下文（阻断直接 preStartBlocked:true，零进程启动）
      const requestedSourceRunId = nonEmpty(context.sourceRunId) ?? undefined;
      let sourceRun: SourceRunRecordLike | null = null;
      if (requestedSourceRunId) {
        if (!options.resolveSourceRun) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'source_resolver_unavailable',
            message: `已指定上游来源 ${requestedSourceRunId}，但驱动未注入来源解析器。`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
        sourceRun = options.resolveSourceRun(requestedSourceRunId);
        if (!sourceRun) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'source_run_not_found',
            message: `找不到上游来源运行：${requestedSourceRunId}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      }

      let targetCheckoutRoot = realpathSafe(workspaceDir);
      let targetCheckoutKey: string | undefined = nonEmpty(context.checkoutKey) ?? undefined;
      if (context.worktree) {
        const rawOrigin = nonEmpty(context.worktree.sourceCheckoutRoot);
        if (rawOrigin) {
          targetCheckoutRoot = realpathSafe(rawOrigin);
          targetCheckoutKey = context.worktree.checkoutKey.startsWith('git:')
            ? `git:${foldPathKey(targetCheckoutRoot, platform)}`
            : context.worktree.checkoutKey;
        } else {
          targetCheckoutRoot = context.worktree.checkoutRoot;
          targetCheckoutKey = context.worktree.checkoutKey;
        }
      } else if (requestedSourceRunId) {
        try {
          const probed = await probeWorkspace(workspaceDir, { platform });
          targetCheckoutRoot = probed.checkoutRoot;
          targetCheckoutKey = targetCheckoutKey ?? probed.checkoutKey;
        } catch {
          // 忽略 git 探测异常
        }
      }

      const unified = resolveUnifiedContext({
        caseContextEmbeddedInRawPrompt: context.caseContextEmbeddedInRawPrompt,
        sourceRun,
        requestedSourceRunId,
        sourceMode: context.sourceMode,
        driverProfile: 'acp',
        runsDir: context.runsDir,
        targetCheckoutRoot,
        targetCheckoutKey,
        platform,
        existingPendingMeta: context.pendingDeliveryMeta,
      });

      if (!unified.ok) {
        return createImmediateBlockedHandle(context.runId, {
          status: 'blocked',
          reason: unified.reason,
          message: unified.message,
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        });
      }

      // 2. 校验显式 hermesHome（优先级：context.hermesHome -> context.hermes.hermesHome -> options.hermesHome）
      const explicitHermesHome =
        nonEmpty(context.hermesHome) ??
        nonEmpty(context.hermes?.hermesHome) ??
        nonEmpty(options.hermesHome);

      let workerEnv: Record<string, string>;
      let resolvedHermesHome: string | null;
      try {
        const built = buildHermesWorkerEnv(
          options.baseEnv ?? process.env,
          explicitHermesHome,
          workspaceDir,
        );
        workerEnv = built.env;
        resolvedHermesHome = built.resolvedHermesHome;
      } catch (err) {
        const reason =
          err instanceof ContractError && err.reason ? err.reason : 'invalid_hermes_home';
        return createImmediateBlockedHandle(context.runId, {
          status: 'blocked',
          reason,
          message: err instanceof Error ? err.message : String(err),
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        });
      }

      // 3. 检查 Hermes CLI 存在性（超时/中止严禁降级为未安装，缺 CLI 返回 executable_not_found + preStartBlocked:true）
      let resolveStop: ProbeStopInfo | null = null;
      let resolvedCmd: string | null = null;
      if (options.buildSpawnSpec) {
        resolvedCmd = options.executable ?? 'hermes';
      } else {
        try {
          resolvedCmd = resolveExeFn({
            onTimeout: (info) => {
              if (!resolveStop) resolveStop = info;
            },
          });
        } catch (err) {
          const stop = classifyProbeStopError(err);
          if (stop) {
            resolveStop = stop;
          } else {
            return createImmediateBlockedHandle(context.runId, {
              status: 'blocked',
              reason: 'hermes_probe_failed',
              message: `解析 hermes 可执行文件失败：${err instanceof Error ? err.message : String(err)}`,
              preStartBlocked: true,
              stopEvidence: createUnstartedStopEvidence(),
              result: { warnings: ['hermes_probe_failed'] },
            });
          }
        }
      }
      if (!resolvedCmd) {
        const stop = resolveStop as ProbeStopInfo | null;
        if (stop !== null) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: stop.aborted ? 'ABORTED' : 'ETIMEDOUT',
            message: stop.aborted
              ? '解析 hermes 可执行文件已取消，已阻断启动。'
              : '解析 hermes 可执行文件超时，已阻断启动，禁止降级为未安装。',
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
            result: { warnings: ['hermes_probe_failed'] },
          });
        }
        return createImmediateBlockedHandle(context.runId, {
          status: 'blocked',
          reason: 'executable_not_found',
          message: '未检测到 hermes CLI，请先安装 Hermes 或配置 HERMES_CLI_PATH。',
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
          result: { warnings: ['hermes_not_installed'] },
        });
      }

      // 仅当显式指定非空 hermesHome 时创建指定目录；默认绝不建空 home、绝不复制凭据
      if (resolvedHermesHome !== null) {
        try {
          fs.mkdirSync(resolvedHermesHome, { recursive: true });
        } catch (err) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'hermes_home_prepare_failed',
            message: `无法准备显式 hermesHome 目录（${resolvedHermesHome}）：${err instanceof Error ? err.message : String(err)}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      }

      // 4. 计算逻辑记忆域与互斥键（零磁盘 I/O；独立盲审强制 run 域）
      const resolvedMemory = resolveHermesMemoryKey({
        runId: context.runId,
        caseId: context.caseId,
        memberId: context.memberId,
        workerId: context.workerId,
        checkoutKey: targetCheckoutKey,
        cwd: workspaceDir,
        independentBlind: context.independentBlind === true,
        runMemoryScope: context.memoryScope ?? context.hermes?.memoryScope,
        driverDefaultScope: STATIC_DRIVER_CAPABILITIES['hermes-acp'].defaultMemoryScope,
      });
      const effectiveMemoryKey =
        context.independentBlind === true
          ? resolvedMemory.memoryKey
          : (nonEmpty(context.memoryKey) ?? resolvedMemory.memoryKey);
      const effectiveMemoryScope = resolvedMemory.memoryScope;

      // 5. 装配提示词与待投递元数据候选
      const hasRawPrompt = nonEmpty(context.rawPrompt) !== null;
      const directEntryPaths =
        !hasRawPrompt && context.entryPaths && context.entryPaths.length > 0
          ? normalizeEntryPaths(context.entryPaths)
          : undefined;
      const wrappedExtra = wrapSourceContextSections(unified.sections, unified.mode);
      const promptText = assembleAgyPromptText({
        rawPrompt: hasRawPrompt ? context.rawPrompt : undefined,
        prompt: context.prompt,
        brief: context.brief,
        scope: hasRawPrompt ? undefined : context.scope,
        entryPaths: directEntryPaths,
        wrappedContext: wrappedExtra,
        access: context.access,
      });

      const pendingDeliveryMeta: DeliveredContextMetadata =
        directEntryPaths && !unified.pendingDeliveryMeta.deliveredEntryPaths
          ? { ...unified.pendingDeliveryMeta, deliveredEntryPaths: directEntryPaths }
          : unified.pendingDeliveryMeta;

      const readonlyTask = isHermesReadonlyTask({
        access: context.access,
        purpose: context.purpose,
      });

      let gatewayEvidence =
        context.externalGateway === true || context.hermes?.externalGateway === true;
      let negotiation: HermesConfigNegotiationResult | null = null;

      const baseBinding: Record<string, unknown> = {
        memoryKey: effectiveMemoryKey,
        memoryScope: effectiveMemoryScope,
        requested: {
          model: nonEmpty(context.model),
          effort: nonEmpty(context.thoughtLevel),
          mode: readonlyTask ? nonEmpty(context.mode) : (nonEmpty(context.mode) ?? 'workspace_session'),
        },
        observed: {
          model: null,
          effort: null,
          mode: null,
        },
      };

      const handle = startAcpLifecycle({
        runId: context.runId,
        cwd: workspaceDir,
        capabilities: STATIC_DRIVER_CAPABILITIES['hermes-acp'],
        hooks: context.hooks,
        rpcTimeoutMs,
        stopBudgetMs: options.stopBudgetMs,
        deadlineAt: context.deadlineAt,
        now: options.now,
        resumeSessionId: context.resumeSessionId,
        sessionId: context.sessionId,
        sessionKey: context.sessionKey,
        model: context.model,
        thoughtLevel: context.thoughtLevel,
        mode: context.mode,
        mcpServers: context.mcpServers,
        acpMcpServers: context.acp?.mcpServers,
        peerToolApproval: context.peerToolApproval,
        pendingDeliveryMeta,
        baseBinding,

        spawnProcess: () => {
          const spec: HermesSpawnSpec = options.buildSpawnSpec
            ? options.buildSpawnSpec({
                defaultCommand: resolvedCmd,
                defaultArgs: HERMES_ACP_ARGS,
                cwd: workspaceDir,
                env: workerEnv,
                context,
              })
            : { command: resolvedCmd, args: HERMES_ACP_ARGS, env: workerEnv };

          return spawnFn(spec.command, spec.args, {
            cwd: workspaceDir,
            env: spec.env,
            windowsHide: true,
          });
        },

        onInitialized: (state) => {
          if (detectHermesGatewayEvidence(state.agentCapabilities)) {
            gatewayEvidence = true;
          }
        },

        onSessionOpened: (rawOpenResult) => {
          if (detectHermesGatewayEvidence(rawOpenResult)) {
            gatewayEvidence = true;
          }
        },

        applyCustomConfig: async (transport, state) => {
          negotiation = await negotiateHermesSessionConfig(transport, state, {
            model: context.model,
            effort: context.thoughtLevel,
            mode: context.mode,
            readonlyTask,
            timeoutMs: rpcTimeoutMs,
          });
          baseBinding['requested'] = negotiation.requested;
          baseBinding['observed'] = negotiation.observed;
        },

        onSessionUpdate: (update) => {
          if (detectHermesGatewayEvidence(update)) {
            gatewayEvidence = true;
          }
        },

        hasGatewayEvidence: () => gatewayEvidence,

        buildPromptBlocks: (state) => {
          assertHermesReadonlyPolicyBeforePrompt(state, {
            readonlyTask,
            explicitMode: context.mode,
          });
          return [{ type: 'text', text: promptText }];
        },

        beforePromptWrite: (state) => {
          assertHermesReadonlyPolicyBeforePrompt(state, {
            readonlyTask,
            explicitMode: context.mode,
          });
        },

        collectResultExtras: () => {
          const warnList = negotiation?.warnings ?? [];
          return {
            ...(warnList.length > 0 ? { warnings: [...new Set(warnList)] } : {}),
            ...(gatewayEvidence ? { gatewayEvidence: true } : {}),
            memoryKey: effectiveMemoryKey,
            memoryScope: effectiveMemoryScope,
          };
        },
      });

      const originalWait = handle.wait.bind(handle);
      return {
        runId: handle.runId,
        capabilities: handle.capabilities,
        get endTurnReceived(): boolean {
          return handle.endTurnReceived;
        },
        stop(cause: string): Promise<StopEvidence | null> {
          return handle.stop(cause);
        },
        async wait(): Promise<DriverRunOutcomePort> {
          const outcome = await originalWait();
          if (negotiation) {
            // 保留运行期 session/update(config_option_update) 观测到的最新配置，绝不用发送前快照倒覆盖
            const rawCfg = outcome.bindingPatch?.['config'] as
              | { readonly observed?: Record<string, unknown> }
              | undefined;
            const liveObs = rawCfg?.observed;
            const mergedObserved = {
              model:
                nonEmpty(liveObs?.['model']) ?? negotiation.observed.model,
              effort:
                nonEmpty(liveObs?.['thought_level']) ??
                nonEmpty(liveObs?.['effort']) ??
                negotiation.observed.effort,
              mode:
                nonEmpty(liveObs?.['mode']) ?? negotiation.observed.mode,
            };
            return {
              ...outcome,
              bindingPatch: {
                ...(outcome.bindingPatch ?? {}),
                requested: negotiation.requested,
                observed: mergedObserved,
                memoryKey: effectiveMemoryKey,
                memoryScope: effectiveMemoryScope,
              },
            };
          }
          return outcome;
        },
      };
    },
  };
}
