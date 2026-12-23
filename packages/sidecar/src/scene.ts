// packages/sidecar/src/scene.ts — Sidecar 现场唤起（open_scene：零 Shell 注入、真实 Git worktree 核验与 direct 绑定 cwd）

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type BoardSceneResult,
  type BoardWorkspaceProjection,
  type StorePort,
} from '@ovsr/protocol';
import { normalizeWinPath, realpathSafe } from '@ovsr/platform';
import {
  verifyLinkedWorktreeSync,
  type StoreHandle,
  type WorktreeRetentionVerifier,
} from '@ovsr/store';
import type { WorktreeManager } from './dispatch-context.ts';

export interface OpenTargetRequest {
  readonly kind: 'codex_thread' | 'worktree' | 'workspace';
  readonly target: string;
}

export interface OpenTargetResult {
  readonly opened: boolean;
  readonly fallback?: string;
}

export type OpenTargetExecutor = (
  req: OpenTargetRequest,
) => Promise<OpenTargetResult> | OpenTargetResult;

const CODEX_THREAD_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const BOARD_ID_INVALID_RE = /[\s\x00-\x1f\x7f]/;

function assertValidSceneId(raw: unknown, field: 'runId' | 'caseId'): string {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 256 || BOARD_ID_INVALID_RE.test(raw)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${field} 必须为 1–256 字符且不含空白或控制字符。`,
      { reason: 'invalid_scene_id' },
    );
  }
  return raw;
}

/**
 * 构造无 Shell 解析的 OS 打开命令与参数（彻底杜绝 Windows cmd.exe /c start 命令注入与 &/% 误解析）：
 * - Windows 目录（worktree/workspace）：直接调用 explorer.exe <target>；
 * - Windows Codex URL（已过正则白名单）：直接调用 rundll32.exe url.dll,FileProtocolHandler <target>；
 * - macOS / Linux：open / xdg-open <target>。
 */
export function buildDefaultOpenCommand(
  req: OpenTargetRequest,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } {
  if (platform === 'win32') {
    if (req.kind === 'codex_thread') {
      return {
        command: 'rundll32.exe',
        args: ['url.dll,FileProtocolHandler', req.target],
      };
    }
    return {
      command: 'explorer.exe',
      args: [req.target],
    };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [req.target] };
  }
  return { command: 'xdg-open', args: [req.target] };
}

/** 默认系统现场打开器（零 Shell 解析；打开失败返 opened:false + fallback）。 */
export async function defaultOpenTarget(req: OpenTargetRequest): Promise<OpenTargetResult> {
  const { command, args } = buildDefaultOpenCommand(req, process.platform);
  return await new Promise<OpenTargetResult>((resolve) => {
    execFile(command, [...args], { windowsHide: true, timeout: 5_000 }, (err) => {
      if (err) {
        resolve({ opened: false, fallback: req.target });
        return;
      }
      resolve({ opened: true });
    });
  });
}

function verifyExistingDirectory(dirPath: string): string | null {
  try {
    const resolved = realpathSafe(dirPath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
    return null;
  } catch {
    return null;
  }
}

/** 即时复核 worktree 真实性（拒绝普通非 worktree 目录与缺失目录，绝不降级回退项目根）。 */
async function verifyWorktreeForScene(params: {
  readonly runId: string;
  readonly adapter: string;
  readonly worktreePath: string;
  readonly workspace: BoardWorkspaceProjection | null;
  readonly worktreeManager?: WorktreeManager;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
}): Promise<string | null> {
  const { runId, adapter, worktreePath, workspace, worktreeManager, retentionVerifier } = params;
  const sourceCheckoutRoot =
    typeof workspace?.lifecycle['sourceCheckoutRoot'] === 'string' &&
    workspace.lifecycle['sourceCheckoutRoot'].trim().length > 0
      ? workspace.lifecycle['sourceCheckoutRoot'].trim()
      : undefined;

  if (retentionVerifier) {
    const checked = retentionVerifier({ runId, adapter, worktreePath, workspace });
    return checked.state === 'available' && typeof checked.verifiedWorktreePath === 'string'
      ? verifyExistingDirectory(checked.verifiedWorktreePath)
      : null;
  }

  // 1. 先执行同步 Git linked worktree 结构核验（拒绝普通目录 / 缺失目录）
  const syncChecked = verifyLinkedWorktreeSync(worktreePath, sourceCheckoutRoot);
  if (syncChecked.state !== 'available' || !syncChecked.verifiedWorktreePath) {
    return null;
  }

  // 2. 若配置了 WorktreeManager，进一步执行只读 Git attachExistingWorktree 复核
  if (worktreeManager) {
    try {
      const attached = await worktreeManager.attachExistingWorktree({
        worktreePath: syncChecked.verifiedWorktreePath,
        ...(sourceCheckoutRoot ? { expectedCheckoutRoot: sourceCheckoutRoot } : {}),
        baselineCommit: workspace?.baseCommit ?? undefined,
      });
      if (attached.kind !== 'worktree') {
        return null;
      }
      return verifyExistingDirectory(attached.worktreePath);
    } catch {
      return null;
    }
  }

  return verifyExistingDirectory(syncChecked.verifiedWorktreePath);
}

/** 解析非 Codex direct 运行的真实工作目录（严禁读取共享 direct 工作区上的 lifecycle.worktreeCwd）。 */
function resolveDirectRunSceneTarget(
  run: {
    readonly caseId: string;
    readonly binding: Readonly<Record<string, unknown>>;
    readonly workspace: BoardWorkspaceProjection | null;
    readonly projectRoot: string;
  },
  store: StorePort,
): string {
  // 1. 优先本轮绑定 binding.workspace.cwd
  const boundWs =
    run.binding['workspace'] &&
    typeof run.binding['workspace'] === 'object' &&
    !Array.isArray(run.binding['workspace'])
      ? (run.binding['workspace'] as Record<string, unknown>)
      : null;
  if (typeof boundWs?.['cwd'] === 'string' && boundWs['cwd'].trim().length > 0) {
    return realpathSafe(boundWs['cwd'].trim());
  }

  // 2. 其次本轮绑定 binding.cwd
  if (typeof run.binding['cwd'] === 'string' && run.binding['cwd'].trim().length > 0) {
    return realpathSafe(run.binding['cwd'].trim());
  }

  // 3. 再次读取所属 Case 冻结子目录坐标（caseCwd / caseCwdRel）
  const caseDetail = store.queryCaseDetail(run.caseId);
  const cfg = caseDetail?.config ?? {};
  if (typeof cfg['caseCwd'] === 'string' && cfg['caseCwd'].trim().length > 0) {
    return realpathSafe(cfg['caseCwd'].trim());
  }
  const baseRoot =
    run.workspace?.checkoutRoot && run.workspace.checkoutRoot.trim().length > 0
      ? run.workspace.checkoutRoot.trim()
      : run.projectRoot;
  if (
    typeof cfg['caseCwdRel'] === 'string' &&
    cfg['caseCwdRel'].trim().length > 0 &&
    cfg['caseCwdRel'].trim() !== '.'
  ) {
    return realpathSafe(normalizeWinPath(path.join(baseRoot, cfg['caseCwdRel'].trim())));
  }

  // 4. 回退绑定工作区 checkoutRoot 或项目根
  return realpathSafe(baseRoot);
}

export async function handleOpenScene(params: {
  readonly input: Record<string, unknown>;
  readonly store: StorePort;
  readonly runsDir?: string;
  readonly worktreeManager?: WorktreeManager;
  readonly openTarget?: OpenTargetExecutor;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
}): Promise<
  | { readonly runId: string; readonly scene: BoardSceneResult }
  | { readonly caseId: string; readonly scene: BoardSceneResult }
> {
  const { input, store, runsDir, worktreeManager, retentionVerifier } = params;
  const openTarget = params.openTarget ?? defaultOpenTarget;
  const fullStore = store as Partial<StoreHandle>;

  const keys = Object.keys(input);
  const allowed = new Set(['runId', 'caseId']);
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `open_scene 包含未授权字段：${unknown.join(', ')}`,
      { reason: 'unknown_fields' },
    );
  }

  const hasRunId = input['runId'] !== undefined;
  const hasCaseId = input['caseId'] !== undefined;
  if (hasRunId === hasCaseId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'open_scene 必须且仅能提供 runId 或 caseId 之一。',
      { reason: 'invalid_scene_selector' },
    );
  }

  if (hasRunId) {
    const runId = assertValidSceneId(input['runId'], 'runId');
    if (!fullStore.queryBoardRunDetail) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板 Run 详情查询。');
    }
    const run = fullStore.queryBoardRunDetail(runId, {
      runsDir,
      viewer: 'external',
      retentionVerifier,
    });
    if (!run) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`, {
        reason: 'run_not_found',
      });
    }
    if (run.hidden || run.blindPending) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${runId} 处于未公开盲审保护期，禁止唤起现场。`,
        { reason: 'blind_review_pending' },
      );
    }
    if (run.ephemeral === true) {
      throw new ContractError(
        ERROR_CODES.UNSUPPORTED,
        `临时运行 ${runId} 不支持唤起现场。`,
        { reason: 'ephemeral_run_no_scene' },
      );
    }

    // 1. Codex 持久线程 -> codex://threads/<threadId>
    if (run.adapter === 'codex-gpt') {
      const threadId = typeof run.threadId === 'string' ? run.threadId.trim() : '';
      if (!CODEX_THREAD_ID_RE.test(threadId)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `Codex 运行 ${runId} 缺少符合格式要求的持久 threadId，无法唤起现场。`,
          { reason: 'invalid_codex_thread_id' },
        );
      }
      const url = `codex://threads/${threadId}`;
      const outcome = await openTarget({ kind: 'codex_thread', target: url });
      return {
        runId,
        scene: {
          kind: 'codex_thread',
          opened: outcome.opened,
          label: 'Codex 线程',
          copyId: threadId,
          ...(outcome.fallback !== undefined ? { fallback: outcome.fallback } : {}),
        },
      };
    }

    // 2. Worktree 运行：必须即时复核真实 Git worktree，仅 available 且存在 verifiedWorktreePath 才打开；严禁回退项目根！
    const isWorktree = run.isolation === 'worktree' || run.workspace?.kind === 'worktree';
    if (isWorktree) {
      const candidateWtPath =
        run.worktree ??
        (typeof run.workspace?.lifecycle['worktreePath'] === 'string'
          ? run.workspace.lifecycle['worktreePath']
          : run.workspace?.checkoutRoot);
      const verifiedPath = candidateWtPath
        ? await verifyWorktreeForScene({
            runId,
            adapter: run.adapter,
            worktreePath: candidateWtPath,
            workspace: run.workspace,
            worktreeManager,
            retentionVerifier,
          })
        : null;
      if (!verifiedPath) {
        throw new ContractError(
          ERROR_CODES.NOT_FOUND,
          `运行 ${runId} 关联的 worktree 目录不存在或未通过核实，严禁回退项目根目录。`,
          { reason: 'worktree_missing_or_unverified' },
        );
      }
      const outcome = await openTarget({ kind: 'worktree', target: verifiedPath });
      return {
        runId,
        scene: {
          kind: 'worktree',
          opened: outcome.opened,
          label: 'Worktree 目录',
          copyId: verifiedPath,
          ...(outcome.fallback !== undefined ? { fallback: outcome.fallback } : {}),
        },
      };
    }

    // 3. 非 Codex direct：严格优先本轮绑定 workspace.cwd / binding.cwd / Case 冻结坐标，再回退项目根
    const targetDir = resolveDirectRunSceneTarget(run, store);
    const outcome = await openTarget({ kind: 'workspace', target: targetDir });
    return {
      runId,
      scene: {
        kind: 'workspace',
        opened: outcome.opened,
        label: '工作区目录',
        copyId: targetDir,
        ...(outcome.fallback !== undefined ? { fallback: outcome.fallback } : {}),
      },
    };
  }

  // Case 现场：优先所属 worktree（缺失或未通过核实严禁回退项目根），否则项目根
  const caseId = assertValidSceneId(input['caseId'], 'caseId');
  if (!fullStore.queryBoardCaseDetail) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板 Case 详情查询。');
  }
  const caseDetail = fullStore.queryBoardCaseDetail(caseId, { limit: 1, viewer: 'external' });
  if (!caseDetail) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
      reason: 'case_not_found',
    });
  }

  const ownedWorktree =
    caseDetail.workspaces.find((w) => w.kind === 'worktree' && w.ownerCaseId === caseId) ??
    caseDetail.workspaces.find((w) => w.kind === 'worktree');

  if (ownedWorktree) {
    const rawPath =
      typeof ownedWorktree.lifecycle['worktreePath'] === 'string' &&
      ownedWorktree.lifecycle['worktreePath'].trim().length > 0
        ? ownedWorktree.lifecycle['worktreePath'].trim()
        : ownedWorktree.checkoutRoot;
    const verifiedPath = await verifyWorktreeForScene({
      runId: '',
      adapter: '',
      worktreePath: rawPath,
      workspace: ownedWorktree,
      worktreeManager,
      retentionVerifier,
    });
    if (!verifiedPath) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `Case ${caseId} 所属 worktree 目录不存在或未通过核实，严禁回退项目根目录。`,
        { reason: 'worktree_missing_or_unverified' },
      );
    }
    const outcome = await openTarget({ kind: 'worktree', target: verifiedPath });
    return {
      caseId,
      scene: {
        kind: 'worktree',
        opened: outcome.opened,
        label: 'Worktree 目录',
        copyId: verifiedPath,
        ...(outcome.fallback !== undefined ? { fallback: outcome.fallback } : {}),
      },
    };
  }

  const projectRoot = realpathSafe(caseDetail.projectRoot);
  const outcome = await openTarget({ kind: 'workspace', target: projectRoot });
  return {
    caseId,
    scene: {
      kind: 'workspace',
      opened: outcome.opened,
      label: '项目根目录',
      copyId: projectRoot,
      ...(outcome.fallback !== undefined ? { fallback: outcome.fallback } : {}),
    },
  };
}
