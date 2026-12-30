// packages/sidecar/src/service.ts — Sidecar 业务路由服务（V6 单轨 dispatch / case(open|step|close) / stop / query）

import crypto from 'node:crypto';
import {
  ContractError,
  ERROR_CODES,
  readRawWorkspaceOption,
  resolveValidatedWorkspaceMode,
  type DriverRegistryPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { probeWorkspace } from '@ovsr/platform';
import type { ReconcileCodexOptions } from '@ovsr/drivers';
import type { StoreHandle, WorktreeRetentionVerifier } from '@ovsr/store';
import {
  handleBoardDetail,
  handleBoardList,
  handleOpenBoard,
} from './board-service.ts';
import type { CaseEngine } from './case-engine.ts';
import type { WorktreeManager } from './dispatch-context.ts';
import { handleOpenScene, type OpenTargetExecutor } from './scene.ts';
import { handleV6CaseOpen, handleV6CaseStep } from './service-case-v6.ts';
import { handleFullQueryView } from './service-query.ts';
import { handleV6WorkerDispatch } from './service-worker.ts';
import {
  resolveCaseWorkspaceCoords,
  resolveSidecarWorkspacePath,
  validateWorkspaceSelectors,
} from './service-workspace.ts';
import { WorkersConfigLoader } from './workers.ts';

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
    return resolveSidecarWorkspacePath(this.#store, input, sessionRoot);
  }

  async #handleDispatch(
    input: Record<string, unknown>,
    sessionRoot?: string,
    actor?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return await handleV6WorkerDispatch({
      input,
      sessionRoot,
      actor,
      engine: this.#engine,
      store: this.#store,
      drivers: this.#drivers,
      workersLoader: this.#workersLoader,
      worktreeManager: this.#worktreeManager,
      runsDir: this.#runsDir,
      probeWorkspaceFn: this.#probeWorkspaceFn,
      resolveWorkspacePath: (inp, sr) => this.#resolveWorkspacePath(inp, sr),
      hasExplicitWorkspaceSelector: (inp) => {
        const sel = validateWorkspaceSelectors(inp);
        return Boolean(sel.explicitPath || sel.explicitProjectId);
      },
      assertNotDraining: () => this.#assertNotDraining(),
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
      case 'open': {
        const { workspaceMode } = resolveValidatedWorkspaceMode({
          isolation: input['isolation'],
          workspace: readRawWorkspaceOption(input),
        });
        const resolvedWorkspace = resolveCaseWorkspaceCoords(this.#store, input, sessionRoot);
        return await handleV6CaseOpen({
          input,
          actor,
          resolvedWorkspace,
          validatedWorkspaceMode: workspaceMode,
          store: this.#store,
          engine: this.#engine,
          drivers: this.#drivers,
          workersLoader: this.#workersLoader,
          worktreeManager: this.#worktreeManager,
          runsDir: this.#runsDir,
          probeWorkspaceFn: this.#probeWorkspaceFn,
          assertNotDraining: () => this.#assertNotDraining(),
        });
      }
      case 'step':
        return await handleV6CaseStep({
          input,
          store: this.#store,
          engine: this.#engine,
          drivers: this.#drivers,
          workersLoader: this.#workersLoader,
          assertNotDraining: () => this.#assertNotDraining(),
        });
      case 'close': {
        if (input['acceptVersion'] !== undefined || input['reviewId'] !== undefined) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            'case(close) 已废除 acceptVersion / reviewId 字段，请改用 reason / summary。',
            { reason: 'deprecated_field' },
          );
        }
        const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
        const caseId = asOptionalString(input['caseId']);
        if (!caseId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'case close 必须指定 caseId。');
        }
        return this.#engine.closeCase({
          requestId,
          caseId,
          expectedRevision: asOptionalNumber(input['expectedRevision']),
          reason: asOptionalString(input['reason']),
          summary: asOptionalString(input['summary']),
        });
      }
      default:
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `不支持的 case action=${action}（仅允许 open / step / close）。`,
          { reason: 'unsupported_case_action', details: { action } },
        );
    }
  }

  async #handleStop(input: Record<string, unknown>): Promise<unknown> {
    validateWorkspaceSelectors(input);
    const requestId = asOptionalString(input['requestId']) ?? `req-${crypto.randomUUID()}`;
    const runId = asOptionalString(input['runId']);
    const caseId = asOptionalString(input['caseId']);
    const workerId = asOptionalString(input['workerId']);
    if (!runId && !caseId && !workerId) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 必须指定 runId、workerId 或 caseId。');
    }
    return await this.#engine.stop({
      requestId,
      runId,
      caseId,
      workerId,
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
