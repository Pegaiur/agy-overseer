// packages/sidecar/src/service.ts — Sidecar 业务路由服务（dispatch / case / stop / query）

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContractError,
  ERROR_CODES,
  isLegacyCompatibleCanonicalIntent,
  type DriverRegistryPort,
  type StorePort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldPathKey, probeWorkspace, realpathSafe } from '@ovsr/platform';
import type { CaseEngine } from './case-engine.ts';
import {
  dispatchSingleByWorkspaceMode,
  parseSingleDispatchPlan,
  type WorktreeManager,
} from './dispatch-context.ts';
import {
  handleFullQueryView,
  handleMultiTemplateCaseStart,
  parseResumeCaseInput,
} from './service-case-multi.ts';

export interface SidecarCallRequest {
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly op: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly sessionRoot?: string;
}

export interface SidecarServiceOptions {
  readonly engine: CaseEngine;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly worktreeManager?: WorktreeManager;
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

const WORKSPACE_PATH_SELECTOR_KEYS = [
  'projectPath',
  'cwd',
  'workspacePath',
  'targetPath',
] as const;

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
  readonly #store: StorePort;
  readonly #drivers: DriverRegistryPort;
  readonly #worktreeManager?: WorktreeManager;
  readonly #probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
  readonly #isDraining?: () => boolean;

  constructor(options: SidecarServiceOptions) {
    this.#engine = options.engine;
    this.#store = options.store;
    this.#drivers = options.drivers;
    this.#worktreeManager = options.worktreeManager;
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

    validateWorkspaceSelectors(input);

    switch (req.op) {
      case 'dispatch':
        return await this.#handleDispatch(input, req.sessionRoot, req.actor);
      case 'case':
        return await this.#handleCase(input, req.sessionRoot, req.actor);
      case 'stop':
        return await this.#handleStop(input);
      case 'query':
        return this.#handleQuery(input);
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
      return { cwd: realpathSafe(explicitPath) };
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
  ): Promise<unknown> {
    const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const { plan, inputPayload, commonLaunchMeta } = parseSingleDispatchPlan(input, actor);

    const existingReuseWs =
      plan.workspaceMode === 'reuse' && plan.workspaceId
        ? this.#store.queryWorkspace(plan.workspaceId)
        : null;

    let cwd: string;
    let explicitProjectId: string | undefined;
    let hasCallerPath = false;
    const selectors = validateWorkspaceSelectors(input);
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
    } else if (plan.workspaceMode === 'reuse') {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到待重挂的工作区：${String(plan.workspaceId)}`,
        { reason: 'workspace_not_found', details: { workspaceId: plan.workspaceId } },
      );
    } else {
      const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
      cwd = resolved.cwd;
      explicitProjectId = resolved.explicitProjectId;
    }

    // 先于驱动可用性与工作树建树检查既有 requestId 控制帖：同意图同冻结 cwd 重放原回执，换驱动/换意图一律报 REQUEST_CONFLICT
    const existingReq = this.#store.queryRequest(requestId, 'internal_gather');
    if (existingReq) {
      const storedIntent =
        typeof existingReq.payload['canonicalIntent'] === 'string'
          ? existingReq.payload['canonicalIntent']
          : '';
      const storedCwd =
        typeof existingReq.payload['frozenCwd'] === 'string'
          ? foldPathKey(existingReq.payload['frozenCwd'])
          : '';
      const foldedCwd = foldPathKey(cwd);
      const intentMatches = isLegacyCompatibleCanonicalIntent(storedIntent, plan.canonicalIntent);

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

    if (!this.#drivers.hasAdapter(plan.adapter)) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `驱动 ${plan.adapter} 尚未就绪或未注册。`,
        { reason: 'driver_unavailable', details: { adapter: plan.adapter } },
      );
    }

    const hasImages = Boolean(plan.imagePaths && plan.imagePaths.length > 0);
    const needsWorktreeCap =
      plan.workspaceMode === 'worktree' ||
      (plan.workspaceMode === 'reuse' && existingReuseWs?.kind === 'worktree');
    const needsResumeCap = Boolean(plan.resumeSessionId || plan.sessionId);
    const probeResult = this.#drivers.probe ? await this.#drivers.probe(plan.adapter) : undefined;
    if (this.#drivers.resolveEffectiveCapabilities) {
      const required = {
        ...(hasImages ? { supportsImages: true } : {}),
        ...(needsWorktreeCap ? { supportsWorktree: true } : {}),
        ...(needsResumeCap ? { resumeSession: true } : {}),
      };
      const eff = this.#drivers.resolveEffectiveCapabilities(plan.adapter, {
        ...(probeResult ? { probeResult } : {}),
        ...(Object.keys(required).length > 0 ? { required } : {}),
      });
      if (!eff.ok) {
        if (eff.reason === 'driver_unavailable') {
          throw new ContractError(
            ERROR_CODES.DRIVER_UNAVAILABLE,
            `驱动 ${plan.adapter} 实时探测不可用：${probeResult?.reason ?? eff.unsatisfied.join(', ')}`,
            {
              reason: probeResult?.reason ?? 'driver_unavailable',
              details: {
                adapter: plan.adapter,
                unsatisfied: eff.unsatisfied,
                warnings: eff.warnings,
                ...(eff.candidates ? { candidates: eff.candidates } : {}),
              },
            },
          );
        }
        throw new ContractError(
          ERROR_CODES.UNSUPPORTED,
          `驱动 ${plan.adapter} 不满足派发能力要求：${eff.unsatisfied.join(', ')}`,
          {
            reason: eff.reason ?? 'capability_unsupported',
            details: {
              adapter: plan.adapter,
              unsatisfied: eff.unsatisfied,
              warnings: eff.warnings,
              ...(eff.candidates ? { candidates: eff.candidates } : {}),
            },
          },
        );
      }
    } else if (probeResult && !probeResult.available) {
      throw new ContractError(
        ERROR_CODES.DRIVER_UNAVAILABLE,
        `驱动 ${plan.adapter} 实时探测不可用：${probeResult.reason ?? 'driver_unavailable'}`,
        {
          reason: probeResult.reason ?? 'driver_unavailable',
          details: { adapter: plan.adapter, warnings: probeResult.warnings },
        },
      );
    }

    return await dispatchSingleByWorkspaceMode({
      requestId,
      cwd,
      hasCallerPath,
      explicitProjectId,
      plan,
      inputPayload,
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
        if (template === 'single' && !Array.isArray(input['members'])) {
          return await this.#handleDispatch(input, sessionRoot, actor);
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
        const wsObj =
          input['workspace'] && typeof input['workspace'] === 'object' && !Array.isArray(input['workspace'])
            ? (input['workspace'] as Record<string, unknown>)
            : null;
        const isReuse = wsObj?.['mode'] === 'reuse' && typeof wsObj['workspaceId'] === 'string';
        let cwd: string;
        let explicitProjectId: string | undefined;
        let hasCallerPath = false;
        if (selectors.explicitPath || selectors.explicitProjectId || asOptionalString(sessionRoot)) {
          hasCallerPath = true;
          const resolved = await this.#resolveWorkspacePath(input, sessionRoot);
          cwd = resolved.cwd;
          explicitProjectId = resolved.explicitProjectId;
        } else if (isReuse) {
          const existingWs = this.#store.queryWorkspace(String(wsObj!['workspaceId']));
          if (!existingWs) {
            throw new ContractError(
              ERROR_CODES.NOT_FOUND,
              `找不到待重挂的工作区：${String(wsObj!['workspaceId'])}`,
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
          resolvedWorkspace: { cwd, explicitProjectId, hasCallerPath },
          store: this.#store,
          engine: this.#engine,
          drivers: this.#drivers,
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

  #handleQuery(input: Record<string, unknown>): unknown {
    return handleFullQueryView({
      input,
      store: this.#store,
      drivers: this.#drivers,
    });
  }
}
