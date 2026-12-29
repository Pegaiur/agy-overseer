// packages/sidecar/src/service.ts — Sidecar 业务路由服务（dispatch / case / stop / query）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  MAX_CASE_RUNS,
  WORKSPACE_PATH_SELECTOR_KEYS,
  extractReuseWorkspaceId,
  isReuseWorkspaceMode,
  resolveEffectiveWorkspaceOption,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type DriverCapabilitiesRequirement,
  type DriverProbeResult,
  type DriverRegistryPort,
  type WorkerExecutionSnapshot,
  type WorkerSlotSpec,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  assertAbsoluteLocalPathOrFileUri,
  foldFrozenCwdKey,
  probeWorkspace,
  realpathSafe,
} from '@ovsr/platform';
import type { ReconcileCodexOptions } from '@ovsr/drivers';
import type { StoreHandle, WorktreeRetentionVerifier } from '@ovsr/store';
import {
  handleBoardDetail,
  handleBoardList,
  handleOpenBoard,
} from './board-service.ts';
import type { CaseEngine } from './case-engine.ts';
import {
  dispatchSingleByWorkspaceMode,
  parseSingleDispatchPlan,
  type WorktreeManager,
} from './dispatch-context.ts';
import {
  matchesSingleDispatchReplayIntent,
  resolveDispatchReplayOverrides,
} from './dispatch-parse.ts';
import { handleOpenScene, type OpenTargetExecutor } from './scene.ts';
import {
  handleFullQueryView,
  handleMultiTemplateCaseStart,
  parseResumeCaseInput,
} from './service-case-multi.ts';
import { evaluateInitialCodexEphemeral } from './session-wiring.ts';
import {
  WorkersConfigLoader,
  assertDirectAdapterCapabilitiesAndThrow,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
} from './workers.ts';

export interface SidecarCallRequest {
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly op: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly sessionRoot?: string;
}

export interface SidecarServiceOptions {
  readonly engine: CaseEngine;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader?: WorkersConfigLoader;
  readonly reconcileOptions?: ReconcileCodexOptions;
  readonly worktreeManager?: WorktreeManager;
  readonly runsDir?: string;
  readonly openTarget?: OpenTargetExecutor;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
  readonly probeWorkspaceFn?: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly isDraining?: () => boolean;
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function readStrictOptionalSelector(
  input: Record<string, unknown>,
  key: string,
): { readonly provided: boolean; readonly value?: string } {
  if (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined) {
    return { provided: false };
  }
  if (typeof input[key] !== 'string' || input[key].trim().length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${key} 必须为非空字符串。`,
      { reason: 'invalid_workspace_selector', details: { field: key } },
    );
  }
  return { provided: true, value: input[key].trim() };
}

function validateWorkspaceSelectors(input: Record<string, unknown>): {
  readonly explicitPath?: string;
  readonly explicitProjectId?: string;
} {
  let explicitPath: string | undefined;
  let anyPathProvided = false;
  for (const key of WORKSPACE_PATH_SELECTOR_KEYS) {
    const parsed = readStrictOptionalSelector(input, key);
    if (parsed.provided) {
      anyPathProvided = true;
      if (explicitPath === undefined) {
        explicitPath = parsed.value;
      }
    }
  }
  const projectIdParsed = readStrictOptionalSelector(input, 'projectId');
  if (anyPathProvided && projectIdParsed.provided) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectPath（或 cwd/workspacePath/targetPath）与 projectId 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  return { explicitPath, explicitProjectId: projectIdParsed.value };
}

export class SidecarService {
  readonly #engine: CaseEngine;
  readonly #store: StoreHandle;
  readonly #drivers: DriverRegistryPort;
  readonly #workersLoader: WorkersConfigLoader;
  readonly #reconcileOptions?: ReconcileCodexOptions;
  readonly #worktreeManager?: WorktreeManager;
  readonly #runsDir?: string;
  readonly #openTarget?: OpenTargetExecutor;
  readonly #retentionVerifier?: WorktreeRetentionVerifier;
  readonly #probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly #isDraining?: () => boolean;

  constructor(options: SidecarServiceOptions) {
    this.#engine = options.engine;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#workersLoader = options.workersLoader ?? new WorkersConfigLoader();
    this.#reconcileOptions = options.reconcileOptions;
    this.#worktreeManager = options.worktreeManager;
    this.#runsDir = options.runsDir;
    this.#openTarget = options.openTarget;
    this.#retentionVerifier = options.retentionVerifier;
    this.#probeWorkspaceFn = options.probeWorkspaceFn ?? ((cwd) => probeWorkspace(cwd));
    this.#isDraining = options.isDraining;
  }

  #assertNotDraining(): void {
    if (this.#isDraining?.()) {
      throw new ContractError(
        ERROR_CODES.SIDECAR_OFFLINE,
        'Sidecar 正在排空关闭，拒绝在排空期提交新写操作。',
        { reason: 'draining' },
      );
    }
  }

  async handleCall(req: SidecarCallRequest): Promise<unknown> {
    const input = (req.input && typeof req.input === 'object' && !Array.isArray(req.input)
      ? req.input
      : {}) as Record<string, unknown>;

    // 仅对支持工作区选择器字段的操作跑通用互斥检验；看板与现场接口各自执行严格封闭校验
    if (req.op === 'dispatch' || req.op === 'case' || req.op === 'stop' || req.op === 'query') {
      validateWorkspaceSelectors(input);
    }

    switch (req.op) {
      case 'dispatch':
        return await this.#handleDispatch(input, req.sessionRoot, req.actor);
      case 'case':
        return await this.#handleCase(input, req.sessionRoot, req.actor);
      case 'stop':
        return await this.#handleStop(input);
      case 'query':
        return await this.#handleQuery(input, req.actor);
      case 'open_board':
        return await handleOpenBoard({
          input,
          actor: req.actor,
          sessionRoot: req.sessionRoot,
          instanceId: this.#engine.instanceId,
          store: this.#store,
          drivers: this.#drivers,
          workersLoader: this.#workersLoader,
          runsDir: this.#runsDir,
        });
      case 'board_list':
        return await handleBoardList({
          input,
          actor: req.actor,
          store: this.#store,
          drivers: this.#drivers,
          workersLoader: this.#workersLoader,
          runsDir: this.#runsDir,
        });
      case 'board_detail':
        return handleBoardDetail({
          input,
          store: this.#store,
          runsDir: this.#runsDir,
          retentionVerifier: this.#retentionVerifier,
        });
      case 'open_scene':
        return await handleOpenScene({
          input,
          store: this.#store,
          runsDir: this.#runsDir,
          worktreeManager: this.#worktreeManager,
          openTarget: this.#openTarget,
          retentionVerifier: this.#retentionVerifier,
        });
      default:
        throw new ContractError(
          ERROR_CODES.UNSUPPORTED,
          `不支持的操作：${String(req.op)}`,
          { reason: 'unsupported_op', details: { op: req.op } },
        );
    }
  }

  async #resolveWorkspacePath(
    input: Record<string, unknown>,
    sessionRoot?: string,
  ): Promise<{ readonly cwd: string; readonly explicitProjectId?: string }> {
    const { explicitPath, explicitProjectId } = validateWorkspaceSelectors(input);

    if (explicitPath) {
      return { cwd: realpathSafe(assertAbsoluteLocalPathOrFileUri(explicitPath, 'projectPath')) };
    }
    if (explicitProjectId) {
      const projects = this.#store.listProjects();
      const matched = projects.find((p) => p.projectId === explicitProjectId);
      if (!matched) {
        throw new ContractError(
          ERROR_CODES.NOT_FOUND,
          `找不到已登记的 projectId：${explicitProjectId}`,
          { reason: 'project_not_found', details: { projectId: explicitProjectId } },
        );
      }
      return { cwd: realpathSafe(matched.projectRoot), explicitProjectId };
    }
    if (asOptionalString(sessionRoot)) {
      return { cwd: realpathSafe(sessionRoot!) };
    }
    throw new ContractError(
      ERROR_CODES.WORKSPACE_REQUIRED,
      '必须提供 projectPath / projectId 或唯一会话工作区根路径。',
      { reason: 'workspace_required' },
    );
  }

  async #handleDispatch(
    input: Record<string, unknown>,
    sessionRoot?: string,
    actor?: Readonly<Record<string, unknown>>,
    replayCompat?: {
      readonly hasLiftedConfigMaxRuns: boolean;
      readonly legacyUnliftedMaxRuns: unknown;
    },
  ): Promise<unknown> {
    if (Object.prototype.hasOwnProperty.call(input, 'mode') && input['mode'] !== undefined) {
      if (typeof input['mode'] !== 'string' || input['mode'].trim().length === 0) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 mode 必须为非空字符串。', {
          reason: 'invalid_field_value',
          details: { field: 'mode' },
        });
      }
      const modeLower = input['mode'].trim().toLowerCase();
      if (modeLower === 'any' || modeLower === 'all') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `字段 mode 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${input['mode'].trim()}"。`,
          { reason: 'reserved_wait_mode', details: { field: 'mode' } },
        );
      }
    }
    const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const rawWsObj = resolveEffectiveWorkspaceOption(input);
    const rawReuseWsId = extractReuseWorkspaceId(input);
    const existingReuseWs = rawReuseWsId ? this.#store.queryWorkspace(rawReuseWsId) : null;

    let cwd: string;
    let explicitProjectId: string | undefined;
    let hasCallerPath = false;
    const selectors = validateWorkspaceSelectors(input);
    const hasExplicitPath = Boolean(selectors.explicitPath || asOptionalString(sessionRoot));
    if (selectors.explicitPath || selectors.explicitProjectId || asOptionalString(sessionRoot)) {
      hasCallerPath = true;
      const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
      cwd = resolved.cwd;
      explicitProjectId = resolved.explicitProjectId;
    } else if (existingReuseWs) {
      const wsCwd =
        typeof existingReuseWs.lifecycle['worktreeCwd'] === 'string' &&
        existingReuseWs.lifecycle['worktreeCwd'].length > 0
          ? existingReuseWs.lifecycle['worktreeCwd']
          : existingReuseWs.checkoutRoot;
      cwd = realpathSafe(wsCwd);
    } else if (isReuseWorkspaceMode(input)) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到待重挂的工作区：${String(rawReuseWsId)}`,
        { reason: 'workspace_not_found', details: { workspaceId: rawReuseWsId } },
      );
    } else {
      const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
      cwd = resolved.cwd;
      explicitProjectId = resolved.explicitProjectId;
    }

    const rawWorkerId = asOptionalString(input['workerId']);
    const rawProfile = asOptionalString(input['profile']);
    const rawExplicitAdapter = asOptionalString(input['adapter']);
    const rawExplicitPurpose = asOptionalString(input['purpose']);
    const inferredDefaultSlotId =
      !rawWorkerId && !rawProfile && !rawExplicitAdapter
        ? rawExplicitPurpose === 'review' || rawExplicitPurpose === 'research'
          ? 'gpt-expert'
          : rawExplicitPurpose === 'implement'
            ? 'worker'
            : undefined
        : undefined;

    // 先于最新 workers.json 校验、驱动探测与建树检查既有 requestId 控制帖：
    // 先从原控制帖恢复生效 adapter 再比对原规范意图（含缺失 ephemeralTriState 的旧帖兼容）
    const existingReq = this.#store.queryRequest(requestId, 'internal_gather');
    if (existingReq) {
      const storedIntent =
        typeof existingReq.payload['canonicalIntent'] === 'string'
          ? existingReq.payload['canonicalIntent']
          : '';
      const storedCwd =
        typeof existingReq.payload['frozenCwd'] === 'string' && existingReq.payload['frozenCwd']
          ? foldFrozenCwdKey(existingReq.payload['frozenCwd'])
          : '';
      const foldedCwd = foldFrozenCwdKey(cwd);
      const replayOverrides = resolveDispatchReplayOverrides({
        payload: existingReq.payload,
        storedIntent,
        rawExplicitAdapter,
        rawExplicitPurpose,
        rawProfile,
        rawWorkerId,
        inferredDefaultSlotId,
      });
      const intentMatches = matchesSingleDispatchReplayIntent({
        input,
        actor,
        storedIntent,
        storedPayload: existingReq.payload,
        replayOverrides,
        legacyConfigMaxRunsCompat: replayCompat,
      });

      if (existingReq.action === 'start' && intentMatches && storedCwd === foldedCwd) {
        const receipt = existingReq.receipt;
        return {
          accepted: true,
          requestId,
          caseId: String(receipt['caseId'] ?? existingReq.caseId),
          runId: String(receipt['runId'] ?? ''),
          segment: Number(receipt['segment'] ?? 1),
          revision: Number(receipt['revision'] ?? 1),
          waitId: String(receipt['waitId'] ?? `${existingReq.caseId}.s1`),
          replayed: true,
        };
      }

      throw new ContractError(
        ERROR_CODES.REQUEST_CONFLICT,
        `request_id=${requestId} 已存在但意图或工作目录不一致。`,
        {
          reason: 'idempotency_mismatch',
          details: { requestId, existingCaseId: existingReq.caseId },
        },
      );
    }

    // 非重放新建请求在触发热读/探测/建树前即刻强制守住 maxRuns 1..64 上限
    if (
      input['maxRuns'] !== undefined &&
      (typeof input['maxRuns'] !== 'number' ||
        !Number.isInteger(input['maxRuns']) ||
        input['maxRuns'] < 1 ||
        input['maxRuns'] > MAX_CASE_RUNS)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `maxRuns 必须为 1–${MAX_CASE_RUNS} 之间的正整数。`,
        { reason: 'invalid_max_runs' },
      );
    }

    // 单次 start 按需异步热读并固定同一不可变 workers.json 快照
    const loadedWorkers = await this.#workersLoader.loadHot();
    if (rawWorkerId && rawProfile && rawWorkerId !== rawProfile) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `workerId(${rawWorkerId}) 与 profile(${rawProfile}) 不一致。`,
        { reason: 'profile_worker_mismatch' },
      );
    }
    const requestedSlotId = rawWorkerId ?? rawProfile ?? inferredDefaultSlotId;
    const probeCache = new Map<string, DriverProbeResult | undefined>();
    let resolvedSlot: WorkerSlotSpec | undefined;
    let executionSnapshot: WorkerExecutionSnapshot | undefined;

    if (requestedSlotId && isWorkerSlotSelector(requestedSlotId)) {
      const hasImgs = Array.isArray(input['imagePaths']) && (input['imagePaths'] as unknown[]).length > 0;
      const needsWt =
        rawWsObj?.['mode'] === 'worktree' ||
        input['isolation'] === 'worktree' ||
        (rawWsObj?.['mode'] === 'reuse' && existingReuseWs?.kind === 'worktree');
      const needsRes = Boolean(asOptionalString(input['resumeSessionId']) || asOptionalString(input['sessionId']));
      const rawMemScope = asOptionalString(input['memoryScope']);
      const resolved = await resolveWorkerAndBuildSnapshot({
        loaded: loadedWorkers,
        workerId: requestedSlotId,
        drivers: this.#drivers,
        probeCache,
        overrides: {
          ...(asOptionalString(input['model']) ? { model: asOptionalString(input['model']) } : {}),
          ...(asOptionalString(input['thoughtLevel'])
            ? { thoughtLevel: asOptionalString(input['thoughtLevel']) }
            : {}),
          ...(asOptionalString(input['mode']) ? { mode: asOptionalString(input['mode']) } : {}),
          ...(rawMemScope === 'run' ||
          rawMemScope === 'case' ||
          rawMemScope === 'project' ||
          rawMemScope === 'worker'
            ? { memoryScope: rawMemScope }
            : {}),
        },
        requiredCapabilities: {
          ...(hasImgs ? { supportsImages: true } : {}),
          ...(needsWt ? { supportsWorktree: true } : {}),
          ...(needsRes ? { resumeSession: true } : {}),
        },
      });
      resolvedSlot = resolved.slot;
      executionSnapshot = resolved.executionSnapshot;
    } else if (
      requestedSlotId &&
      !(CANONICAL_DRIVER_IDS as readonly string[]).includes(requestedSlotId)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `未知的 worker/profile 槽位：${requestedSlotId}`,
        { reason: 'unknown_worker_slot', details: { requestedSlotId } },
      );
    }

    const { plan, inputPayload, commonLaunchMeta } = parseSingleDispatchPlan(input, actor, {
      resolvedSlot,
      ...(inferredDefaultSlotId ? { inferredSlotId: inferredDefaultSlotId } : {}),
    });

    const rawEphemeral = typeof input['ephemeral'] === 'boolean' ? input['ephemeral'] : undefined;
    validateExternalCodexEphemeralInput({
      adapter: plan.adapter,
      template: 'single',
      ephemeral: rawEphemeral,
      threadId: plan.threadId,
    });

    if (plan.workspaceMode === 'reuse' && !existingReuseWs) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到待重挂的工作区：${String(plan.workspaceId)}`,
        { reason: 'workspace_not_found', details: { workspaceId: plan.workspaceId } },
      );
    }

    if (!fs.existsSync(cwd)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标工作区目录不存在：${cwd}`,
        { reason: 'workspace_not_found' },
      );
    }

    if (!resolvedSlot) {
      const hasImages = Boolean(plan.imagePaths && plan.imagePaths.length > 0);
      const needsWorktreeCap =
        plan.workspaceMode === 'worktree' ||
        (plan.workspaceMode === 'reuse' && existingReuseWs?.kind === 'worktree');
      const needsResumeCap = Boolean(plan.resumeSessionId || plan.sessionId);
      const requiredCapabilities: DriverCapabilitiesRequirement = {
        ...(hasImages ? { supportsImages: true } : {}),
        ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
        ...(needsResumeCap ? { resumeSession: true } : {}),
      };
      await assertDirectAdapterCapabilitiesAndThrow({
        config: loadedWorkers.config,
        drivers: this.#drivers,
        adapter: plan.adapter,
        excludeWorkerId: plan.workerId ?? '',
        requiredCapabilities,
        probeCache,
      });
    }

    const codexDefaultEphemeral = shouldPersistCodexDefaultEphemeral({
      template: 'single',
      ephemeral: rawEphemeral,
      threadId: plan.threadId,
    });
    const effectiveEphemeral = evaluateInitialCodexEphemeral({
      adapter: plan.adapter,
      template: 'single',
      stage: 'single',
      independentReview: false,
      memberEphemeral: rawEphemeral,
      memberThreadId: plan.threadId,
      caseEphemeral: rawEphemeral,
      caseThreadId: plan.threadId,
      codexDefaultEphemeral,
    });

    return await dispatchSingleByWorkspaceMode({
      requestId,
      cwd,
      hasCallerPath,
      hasExplicitPath,
      explicitProjectId,
      plan,
      inputPayload,
      executionSnapshot: executionSnapshot as unknown as Readonly<Record<string, unknown>> | undefined,
      codexDefaultEphemeral,
      effectiveEphemeral,
      controlIntentMeta: {
        adapter: plan.adapter,
        explicitAdapter: asOptionalString(input['adapter']) ?? null,
        explicitPurpose: asOptionalString(input['purpose']) ?? null,
        strictMaxRunsIntent: true,
        ...(plan.workerId ? { workerId: plan.workerId } : {}),
        ...(plan.sessionKey ? { sessionKey: plan.sessionKey } : {}),
        members: [
          {
            id: 'm1',
            adapter: plan.adapter,
            explicitAdapter: asOptionalString(input['adapter']) ?? null,
            explicitPurpose: asOptionalString(input['purpose']) ?? null,
            ...(plan.workerId ? { workerId: plan.workerId } : {}),
            ...(plan.sessionKey ? { sessionKey: plan.sessionKey } : {}),
          },
        ],
      },
      commonLaunchMeta,
      instanceId: this.#engine.instanceId,
      store: this.#store,
      worktreeManager: this.#worktreeManager,
      probeWorkspaceFn: this.#probeWorkspaceFn,
      assertNotDraining: () => this.#assertNotDraining(),
      startSingleCase: (storeInput, launchMeta) =>
        this.#engine.startSingleCase(storeInput, launchMeta),
    });
  }

  async #handleCase(
    input: Record<string, unknown>,
    sessionRoot?: string,
    actor?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    validateWorkspaceSelectors(input);
    const action = asOptionalString(input['action']);
    if (!action) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case 操作必须指定 action。', {
        reason: 'missing_action',
      });
    }

    switch (action) {
      case 'start': {
        const template = asOptionalString(input['template']) ?? 'single';
        const hasMembers =
          Object.prototype.hasOwnProperty.call(input, 'members') && input['members'] !== undefined;
        if (template === 'single' && !hasMembers) {
          const effectiveWs = resolveEffectiveWorkspaceOption(input);
          const rawCfg =
            input['config'] && typeof input['config'] === 'object' && !Array.isArray(input['config'])
              ? (input['config'] as Record<string, unknown>)
              : null;
          const hasConfigImgs =
            rawCfg !== null &&
            Object.prototype.hasOwnProperty.call(rawCfg, 'imagePaths') &&
            rawCfg['imagePaths'] !== undefined;
          const hasConfigMaxRuns =
            rawCfg !== null &&
            Object.prototype.hasOwnProperty.call(rawCfg, 'maxRuns') &&
            rawCfg['maxRuns'] !== undefined;
          const singleInput =
            effectiveWs !== null || hasConfigImgs || hasConfigMaxRuns
              ? {
                  ...input,
                  ...(effectiveWs !== null ? { workspace: effectiveWs } : {}),
                  ...(hasConfigImgs ? { imagePaths: rawCfg['imagePaths'] } : {}),
                  ...(hasConfigMaxRuns ? { maxRuns: rawCfg['maxRuns'] } : {}),
                }
              : input;
          return await this.#handleDispatch(
            singleInput,
            sessionRoot,
            actor,
            hasConfigMaxRuns
              ? { hasLiftedConfigMaxRuns: true, legacyUnliftedMaxRuns: input['maxRuns'] }
              : undefined,
          );
        }
        if (Object.prototype.hasOwnProperty.call(input, 'mode') && input['mode'] !== undefined) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            '含 members 的 case(start) 禁止传入顶层 mode，请在对应成员的 members[i].mode 中指定驱动运行模式。',
            { reason: 'top_level_mode_forbidden_with_members' },
          );
        }
        if (
          template !== 'single' &&
          template !== 'consult' &&
          template !== 'review_loop' &&
          template !== 'salon'
        ) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `不支持的模板：${template}`,
            { reason: 'unsupported_template', details: { template } },
          );
        }
        const selectors = validateWorkspaceSelectors(input);
        const reuseWsId = extractReuseWorkspaceId(input);
        const isReuse = reuseWsId !== undefined;
        let cwd: string;
        let explicitProjectId: string | undefined;
        let hasCallerPath = false;
        const hasExplicitPath = Boolean(selectors.explicitPath || asOptionalString(sessionRoot));
        if (selectors.explicitPath || selectors.explicitProjectId || asOptionalString(sessionRoot)) {
          hasCallerPath = true;
          const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
          cwd = resolved.cwd;
          explicitProjectId = resolved.explicitProjectId;
        } else if (isReuse) {
          const existingWs = this.#store.queryWorkspace(reuseWsId);
          if (!existingWs) {
            throw new ContractError(
              ERROR_CODES.NOT_FOUND,
              `找不到待重挂的工作区：${reuseWsId}`,
              { reason: 'workspace_not_found' },
            );
          }
          cwd = realpathSafe(existingWs.checkoutRoot);
        } else {
          const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
          cwd = resolved.cwd;
          explicitProjectId = resolved.explicitProjectId;
        }
        return await handleMultiTemplateCaseStart({
          input,
          actor,
          resolvedWorkspace: { cwd, explicitProjectId, hasCallerPath, hasExplicitPath },
          store: this.#store,
          engine: this.#engine,
          drivers: this.#drivers,
          workersLoader: this.#workersLoader,
          worktreeManager: this.#worktreeManager,
          probeWorkspaceFn: this.#probeWorkspaceFn,
          assertNotDraining: () => this.#assertNotDraining(),
        });
      }
      case 'pause': {
        const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
        const caseId = asOptionalString(input['caseId']);
        if (!caseId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case pause 必须指定 caseId。');
        }
        return this.#engine.pauseCase({
          requestId,
          caseId,
          expectedRevision: asOptionalNumber(input['expectedRevision']),
          reason: asOptionalString(input['reason']),
        });
      }
      case 'resume': {
        this.#assertNotDraining();
        const resumeInput = parseResumeCaseInput(input);
        return this.#engine.resumeCase(resumeInput);
      }
      case 'close': {
        const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
        const caseId = asOptionalString(input['caseId']);
        if (!caseId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case close 必须指定 caseId。');
        }
        const acceptVersion =
          typeof input['acceptVersion'] === 'number' || typeof input['acceptVersion'] === 'string'
            ? input['acceptVersion']
            : undefined;
        const reviewId =
          typeof input['reviewId'] === 'number' || typeof input['reviewId'] === 'string'
            ? input['reviewId']
            : undefined;
        return this.#engine.closeCase({
          requestId,
          caseId,
          expectedRevision: asOptionalNumber(input['expectedRevision']),
          reason: asOptionalString(input['reason']),
          summary: asOptionalString(input['summary']),
          acceptVersion,
          reviewId,
        });
      }
      case 'release': {
        const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
        const runId = asOptionalString(input['runId']);
        if (!runId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case release 必须指定 runId。');
        }
        return this.#engine.releaseRun({
          requestId,
          runId,
          caseId: asOptionalString(input['caseId']),
          workspaceId: asOptionalString(input['workspaceId']),
          expectedRevision: asOptionalNumber(input['expectedRevision']),
          confirmedStopped:
            typeof input['confirmedStopped'] === 'boolean' ? input['confirmedStopped'] : undefined,
          reason: asOptionalString(input['reason']),
          note: asOptionalString(input['note']),
        });
      }
      default:
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `不支持的 case action=${action}。`,
          { reason: 'unsupported_case_action', details: { action } },
        );
    }
  }

  async #handleStop(input: Record<string, unknown>): Promise<unknown> {
    validateWorkspaceSelectors(input);
    const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const runId = asOptionalString(input['runId']);
    const caseId = asOptionalString(input['caseId']);
    if (!runId && !caseId) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 必须指定 runId 或 caseId。');
    }
    return await this.#engine.stop({
      requestId,
      runId,
      caseId,
      expectedRevision: asOptionalNumber(input['expectedRevision']),
      reason: asOptionalString(input['reason']),
    });
  }

  async #handleQuery(
    input: Record<string, unknown>,
    actor?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return await handleFullQueryView({
      input,
      actor,
      store: this.#store,
      drivers: this.#drivers,
      workersLoader: this.#workersLoader,
      reconcileOptions: this.#reconcileOptions,
      runsDir: this.#runsDir,
    });
  }
}
