// packages/sidecar/src/workspace-coords.ts — worktree 复挂 cwdRel 三态优先级与检出身份单一权威推导

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type WorkspaceKind,
  type WorkspaceProbeResult,
  type WorkspaceSnapshotPort,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, isWithinRootWin, normalizeWinPath, realpathSafe } from '@ovsr/platform';
import { normalizeCwdRel } from '@ovsr/drivers';
import type { CaseDetailView, StoreHandle } from '@ovsr/store';
import {
  collectRepoProjectIdAliases,
  normalizePhysicalRepoIdentity,
  resolveProjectIdForRepo,
  resolveReuseWorkspaceSourceRoot,
} from './project-id.ts';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function joinCheckoutRel(checkoutRoot: string, cwdRel: string): string {
  const normRoot = normalizeWinPath(checkoutRoot);
  return cwdRel === '.' ? normRoot : normalizeWinPath(path.join(normRoot, cwdRel));
}

/**
 * 推导多席 reuse 建案的幂等坐标 cwd：
 * - 当调用方省略显式路径（hasExplicitPath=false）时，将生效子目录回落到 workspace.lifecycle.cwdRel，
 *   确保“省略路径复挂子目录”与“显式传工作树根目录（cwdRel='.'）”在预检重放与事务内重放产生不同 foldedCwd（P1-3）。
 */
export function resolveReuseIdempotencyCwd(params: {
  readonly store: StoreHandle;
  readonly reuseWorkspaceId: string | undefined;
  readonly callerCwd: string;
  readonly hasExplicitPath: boolean;
}): string {
  const { store, reuseWorkspaceId, callerCwd, hasExplicitPath } = params;
  if (!reuseWorkspaceId || hasExplicitPath) return callerCwd;
  const ws = store.queryWorkspace(reuseWorkspaceId);
  if (!ws) return callerCwd;
  const storedCwdRel = normalizeCwdRel(nonEmptyStr(ws.lifecycle['cwdRel']) ?? '.');
  return joinCheckoutRel(ws.checkoutRoot, storedCwdRel);
}

export interface ResolvedReuseStartCoords {
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sourceRoot: string;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly expectedCheckoutRoot?: string;
}

/**
 * 统一 dispatch 单发与多成员 case(start) 的 mode='reuse' 复挂坐标决策（契约 D / P1-7）：
 * 1. 显式传入该 worktree 内合法子目录 -> 采用该 cwdRel（越界或目录不存在报 INVALID_INPUT）；
 * 2. 显式传入仓根（含原仓根或 worktree 根） -> cwdRel = '.'；
 * 3. 省略路径（含仅传 projectId） -> 回落 workspace.lifecycle.cwdRel（缺失取 '.'）；
 * 同时统一校验跨仓/跨检出与 explicitProjectId 归属，严守原检出身份。
 */
export function resolveReuseStartWorkspaceCoords(params: {
  readonly store: StoreHandle;
  readonly workspace: WorkspaceSnapshotPort;
  readonly hasCallerPath: boolean;
  readonly hasExplicitPath: boolean;
  readonly callerCwd?: string;
  readonly callerProbe?: WorkspaceProbeResult;
  readonly explicitProjectId?: string;
}): ResolvedReuseStartCoords {
  const { store, workspace, hasCallerPath, hasExplicitPath, callerCwd, callerProbe, explicitProjectId } =
    params;

  const sourceRoot = resolveReuseWorkspaceSourceRoot({ store, workspace });
  const allowedProjectIds = collectRepoProjectIdAliases({
    store,
    repoKey: workspace.repoKey,
    projectRoot: sourceRoot,
  });
  const baseProjectId = resolveProjectIdForRepo({
    store,
    repoKey: workspace.repoKey,
    projectRoot: sourceRoot,
  });

  if (explicitProjectId && !allowedProjectIds.has(explicitProjectId)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `reuse 工作区 ${workspace.id} 归属项目 ${baseProjectId}，与显式 projectId=${explicitProjectId} 不一致。`,
      { reason: 'source_checkout_mismatch' },
    );
  }

  let expectedCheckoutRoot: string | undefined =
    workspace.kind === 'worktree' &&
    foldFrozenCwdKey(sourceRoot) !== foldFrozenCwdKey(workspace.checkoutRoot)
      ? sourceRoot
      : undefined;
  let projectRoot = expectedCheckoutRoot ?? sourceRoot;
  let projectId = baseProjectId;

  if (hasCallerPath && callerProbe) {
    const callerRoot = foldFrozenCwdKey(callerProbe.checkoutRoot);
    const allowedRoots = new Set([
      foldFrozenCwdKey(workspace.checkoutRoot),
      foldFrozenCwdKey(sourceRoot),
    ]);
    if (
      normalizePhysicalRepoIdentity(callerProbe.repoKey) !==
        normalizePhysicalRepoIdentity(workspace.repoKey) ||
      !allowedRoots.has(callerRoot)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `reuse 工作区 ${workspace.id} 与调用方路径 ${callerCwd ?? callerProbe.cwd} 不属于同一仓库检出。`,
        { reason: 'source_checkout_mismatch' },
      );
    }
    if (workspace.kind === 'direct') {
      expectedCheckoutRoot = callerProbe.checkoutRoot;
      projectRoot = callerProbe.checkoutRoot;
    } else if (!expectedCheckoutRoot) {
      expectedCheckoutRoot = callerProbe.checkoutRoot;
    }
    projectId = resolveProjectIdForRepo({
      store,
      repoKey: callerProbe.repoKey,
      projectRoot,
    });
  }

  const storedCwdRel = nonEmptyStr(workspace.lifecycle['cwdRel']) ?? '.';
  let cwdRel: string;
  let cwd: string;

  if (hasExplicitPath && callerProbe) {
    if (workspace.kind === 'worktree') {
      const normalizedCallerRel = normalizeCwdRel(callerProbe.cwdRel);
      if (normalizedCallerRel === '.') {
        // 规则 ②：显式传入仓根 -> cwdRel = '.'
        cwdRel = '.';
        cwd = normalizeWinPath(workspace.checkoutRoot);
      } else {
        // 规则 ①：显式传入该 worktree 内合法子目录 -> 校验边界与目录存在性后采用该 cwdRel
        const candidateCwd = joinCheckoutRel(workspace.checkoutRoot, normalizedCallerRel);
        if (!isWithinRootWin(candidateCwd, workspace.checkoutRoot)) {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `复挂子目录越出工作树边界：${normalizedCallerRel}`,
            { reason: 'worktree_subdir_escape' },
          );
        }
        if (fs.existsSync(workspace.checkoutRoot)) {
          let isValidDir = false;
          try {
            isValidDir = fs.existsSync(candidateCwd) && fs.statSync(candidateCwd).isDirectory();
          } catch {
            isValidDir = false;
          }
          if (!isValidDir) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              `复挂工作树 ${workspace.id} 内不存在目标子目录：${normalizedCallerRel}`,
              { reason: 'worktree_subdir_not_found' },
            );
          }
          const realWtRoot = normalizeWinPath(realpathSafe(workspace.checkoutRoot));
          const realCandidateCwd = normalizeWinPath(realpathSafe(candidateCwd));
          if (!isWithinRootWin(realCandidateCwd, realWtRoot)) {
            throw new ContractError(
              ERROR_CODES.INVALID_INPUT,
              `复挂子目录经符号链接越出工作树边界：${normalizedCallerRel}`,
              { reason: 'worktree_subdir_escape' },
            );
          }
        }
        cwdRel = normalizedCallerRel;
        cwd = candidateCwd;
      }
    } else {
      cwdRel = normalizeCwdRel(callerProbe.cwdRel);
      cwd = normalizeWinPath(callerProbe.cwd);
    }
  } else {
    // 规则 ③：省略路径 -> 回落 workspace.lifecycle.cwdRel（缺失取 '.'）
    cwdRel = normalizeCwdRel(storedCwdRel);
    cwd = joinCheckoutRel(workspace.checkoutRoot, cwdRel);
  }

  return {
    cwd,
    cwdRel,
    sourceRoot,
    projectRoot,
    projectId,
    ...(expectedCheckoutRoot ? { expectedCheckoutRoot } : {}),
  };
}

/**
 * 统一已预留 Run（含 resume 与同案后继轮）的坐标解析（规则 ③）：
 * - worktree 复挂 / 非隔离运行：优先消费 Case 冻结坐标 caseCwdRel，缺失再回落 workspace.lifecycle.cwdRel；
 * - direct 共享工作区：仅消费 Case 自身冻结坐标（严禁跨案污染全局 lifecycle_json）；
 * - 作者树只读隔离：在 sourceCheckoutRoot 上优先消费 caseCwdRel，缺失回落 lifecycle.cwdRel。
 */
export function resolveStoredRunWorkspaceCoords(params: {
  readonly caseDetail: CaseDetailView;
  readonly workspace: WorkspaceSnapshotPort | null | undefined;
  readonly isolateReadOnly: boolean;
  /** 优先消费 Run 预留期冻结的物理 sourceCheckoutRoot，避免隔离只读成员 cwd 随来源 Junction 漂移。 */
  readonly frozenSourceCheckoutRoot?: string;
}): {
  readonly cwd: string;
  readonly cwdRel: string;
  readonly sourceCheckoutRoot: string;
} {
  const { caseDetail, workspace, isolateReadOnly, frozenSourceCheckoutRoot } = params;
  const lc = workspace?.lifecycle ?? {};
  const sourceCheckoutRoot =
    nonEmptyStr(frozenSourceCheckoutRoot) ??
    nonEmptyStr(lc['sourceCheckoutRoot']) ??
    caseDetail.projectRoot;
  const caseCwdRel = nonEmptyStr(caseDetail.config['caseCwdRel']);
  const caseCwd = nonEmptyStr(caseDetail.config['caseCwd']);
  const storedCwdRel = nonEmptyStr(lc['cwdRel']);

  if (isolateReadOnly && workspace) {
    const cwdRel = normalizeCwdRel(caseCwdRel ?? storedCwdRel ?? '.');
    return {
      cwd: joinCheckoutRel(sourceCheckoutRoot, cwdRel),
      cwdRel,
      sourceCheckoutRoot,
    };
  }

  const checkoutRoot = workspace?.checkoutRoot ?? caseDetail.projectRoot;
  if (workspace?.kind === 'worktree') {
    const cwdRel = normalizeCwdRel(caseCwdRel ?? storedCwdRel ?? '.');
    const cwd =
      caseCwdRel !== undefined
        ? joinCheckoutRel(checkoutRoot, cwdRel)
        : (nonEmptyStr(lc['worktreeCwd']) ?? joinCheckoutRel(checkoutRoot, cwdRel));
    return { cwd: normalizeWinPath(cwd), cwdRel, sourceCheckoutRoot };
  }

  const cwdRel = normalizeCwdRel(caseCwdRel ?? '.');
  const cwd = caseCwd ?? joinCheckoutRel(checkoutRoot, cwdRel);
  return { cwd: normalizeWinPath(cwd), cwdRel, sourceCheckoutRoot };
}

export interface ResolvedFrozenWorkerContinueWorkspace {
  readonly cwd: string;
  readonly workspace: WorkspaceProbeResult;
  readonly workspaceKind: WorkspaceKind;
  readonly workspaceId?: string;
  readonly baseCommit?: string | null;
  readonly sourceTargetRoot: string;
  readonly sourceTargetKey?: string;
}

/**
 * 恢复 V6 Worker 房外续问的冻结工作区身份（严禁拿调用方隐式 sessionRoot 重探或写死 direct）：
 * - 优先读取 Worker 原独立运行的冻结 workspaceId、物理 kind、冻结 cwd/cwdRel/checkoutRoot/baseCommit；
 * - 若调用方显式指定了 projectPath/projectId，仅核验其与原冻结工作区属于同一仓库检出；
 * - worktree 保留物理 kind='worktree' 与原 baseCommit，direct 保留原检出并刷新实时 gitProbeAnchor。
 */
export async function resolveFrozenWorkerContinueWorkspace(params: {
  readonly store: StoreHandle;
  readonly workerId: string;
  readonly existingDetail: CaseDetailView;
  readonly hasExplicitSelector: boolean;
  readonly resolveExplicitPath: () => Promise<{ readonly cwd: string; readonly explicitProjectId?: string }>;
  readonly probeWorkspaceFn: (cwd: string) => Promise<WorkspaceProbeResult>;
}): Promise<ResolvedFrozenWorkerContinueWorkspace> {
  const { store, workerId, existingDetail, hasExplicitSelector, resolveExplicitPath, probeWorkspaceFn } =
    params;

  let frozenWsId: string | undefined;
  let lastRunFrozen: {
    readonly checkoutRoot?: string;
    readonly checkoutKey?: string;
    readonly sourceCheckoutRoot?: string;
  } | null = null;
  for (let i = existingDetail.runs.length - 1; i >= 0; i -= 1) {
    const r = store.queryRunDetail(existingDetail.runs[i]!.runId, 'internal_gather');
    if (r?.workspaceId && !frozenWsId) {
      frozenWsId = r.workspaceId;
    }
    if (!lastRunFrozen && r) {
      const raw = r.input['expectedLockedCheckout'];
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Readonly<Record<string, unknown>>;
        const checkoutRoot = nonEmptyStr(obj['checkoutRoot']);
        const checkoutKey = nonEmptyStr(obj['checkoutKey']);
        const sourceCheckoutRoot = nonEmptyStr(obj['sourceCheckoutRoot']);
        if (checkoutRoot || checkoutKey || sourceCheckoutRoot) {
          lastRunFrozen = { checkoutRoot, checkoutKey, sourceCheckoutRoot };
        }
      }
    }
    if (frozenWsId && lastRunFrozen) break;
  }
  const frozenWs =
    (frozenWsId ? store.queryWorkspace(frozenWsId) : null) ??
    existingDetail.workspaces[0] ??
    null;

  if (!frozenWs) {
    const fallbackCwd =
      typeof existingDetail.config['caseCwd'] === 'string' &&
      existingDetail.config['caseCwd'].trim().length > 0
        ? (existingDetail.config['caseCwd'] as string).trim()
        : existingDetail.projectRoot;
    const cwd = normalizeWinPath(fallbackCwd);
    if (!fs.existsSync(cwd)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
        reason: 'workspace_not_found',
      });
    }
    const workspace = await probeWorkspaceFn(cwd);
    return {
      cwd,
      workspace,
      workspaceKind: 'direct',
      sourceTargetRoot: workspace.checkoutRoot,
      sourceTargetKey: workspace.checkoutKey,
    };
  }

  const coords = resolveStoredRunWorkspaceCoords({
    caseDetail: existingDetail,
    workspace: frozenWs,
    isolateReadOnly: false,
    frozenSourceCheckoutRoot: lastRunFrozen?.sourceCheckoutRoot,
  });
  const cwd = coords.cwd;
  if (!fs.existsSync(cwd)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `目标工作区目录不存在：${cwd}`, {
      reason: 'workspace_not_found',
    });
  }

  const isHeldBySelf = frozenWs.ownerCaseId === workerId;
  const frozenLockedRoot = isHeldBySelf
    ? nonEmptyStr(frozenWs.lifecycle['lockedPhysicalCheckoutRoot'])
    : undefined;
  const frozenLockedKey = isHeldBySelf
    ? nonEmptyStr(frozenWs.lifecycle['lockedPhysicalCheckoutKey'])
    : undefined;

  if (frozenWs.kind === 'worktree') {
    const effectiveSourceRoot = lastRunFrozen?.sourceCheckoutRoot ?? coords.sourceCheckoutRoot;
    if (hasExplicitSelector) {
      const callerResolved = await resolveExplicitPath();
      const callerProbed = await probeWorkspaceFn(callerResolved.cwd);
      const allowedRoots = new Set([
        foldFrozenCwdKey(frozenLockedRoot ?? frozenWs.checkoutRoot),
        foldFrozenCwdKey(effectiveSourceRoot),
      ]);
      if (
        normalizePhysicalRepoIdentity(callerProbed.repoKey) !==
          normalizePhysicalRepoIdentity(frozenWs.repoKey) ||
        !allowedRoots.has(foldFrozenCwdKey(callerProbed.checkoutRoot))
      ) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `续问 Worker ${workerId} 绑定冻结工作区 ${frozenWs.id}，与显式路径 ${callerResolved.cwd} 不属于同一仓库检出。`,
          { reason: 'source_checkout_mismatch' },
        );
      }
    }
    return {
      cwd,
      workspaceId: frozenWs.id,
      workspaceKind: 'worktree',
      baseCommit: frozenWs.baseCommit,
      workspace: {
        cwd,
        checkoutRoot: frozenWs.checkoutRoot,
        checkoutKey: frozenWs.checkoutKey,
        repoKey: frozenWs.repoKey,
        cwdRel: coords.cwdRel,
        gitState: 'git',
      },
      sourceTargetRoot: effectiveSourceRoot,
    };
  }

  const probedDirect = await probeWorkspaceFn(cwd);
  // direct Worker 续问锚定于持锁冻结快照 / 上轮产生期物理快照 / 实探 cwd，严禁消费已漂移的无锁共享行
  const effectiveDirectRoot =
    frozenLockedRoot ?? lastRunFrozen?.checkoutRoot ?? probedDirect.checkoutRoot;
  const effectiveDirectKey =
    frozenLockedKey ?? lastRunFrozen?.checkoutKey ?? probedDirect.checkoutKey;
  const effectiveDirectRootFold = foldFrozenCwdKey(effectiveDirectRoot);

  if (
    (frozenLockedRoot || lastRunFrozen?.checkoutRoot) &&
    foldFrozenCwdKey(probedDirect.checkoutRoot) !== effectiveDirectRootFold
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `续问 Worker ${workerId} 工作目录物理检出已漂移（expected=${effectiveDirectRoot}, actual=${probedDirect.checkoutRoot}），拒绝继续执行。`,
      { reason: 'worktree_identity_drift' },
    );
  }

  if (hasExplicitSelector) {
    const callerResolved = await resolveExplicitPath();
    const callerProbed = await probeWorkspaceFn(callerResolved.cwd);
    if (
      normalizePhysicalRepoIdentity(callerProbed.repoKey) !==
        normalizePhysicalRepoIdentity(probedDirect.repoKey) ||
      foldFrozenCwdKey(callerProbed.checkoutRoot) !== effectiveDirectRootFold
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `续问 Worker ${workerId} 绑定冻结工作区 ${frozenWs.id}，与显式路径 ${callerResolved.cwd} 不属于同一仓库检出。`,
        { reason: 'source_checkout_mismatch' },
      );
    }
  }

  const wsStillMatches =
    isHeldBySelf || foldFrozenCwdKey(frozenWs.checkoutRoot) === effectiveDirectRootFold;
  return {
    cwd,
    ...(wsStillMatches ? { workspaceId: frozenWs.id } : {}),
    workspaceKind: 'direct',
    baseCommit: wsStillMatches ? frozenWs.baseCommit : null,
    workspace: {
      cwd,
      checkoutRoot: wsStillMatches ? frozenWs.checkoutRoot : probedDirect.checkoutRoot,
      checkoutKey: wsStillMatches ? frozenWs.checkoutKey : probedDirect.checkoutKey,
      repoKey: wsStillMatches ? frozenWs.repoKey : probedDirect.repoKey,
      cwdRel: coords.cwdRel,
      gitState: probedDirect.gitState,
      ...(probedDirect.gitProbeAnchor ? { gitProbeAnchor: probedDirect.gitProbeAnchor } : {}),
    },
    sourceTargetRoot: effectiveDirectRoot,
    sourceTargetKey: effectiveDirectKey,
  };
}
