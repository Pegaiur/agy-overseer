// 原生现场打开器（v4）：唤起 Codex Desktop 线程深链、工作区目录或隔离工作树目录（支持 run 与 caseRecord）。
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  resolveRealLocalDir,
  resolveWindowsSystemRoot,
} from '../platform/fs-security.mjs';
import { resolveRunIsolation } from '../shared/contract.mjs';

const THREAD_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const CONTROL_OR_QUOTE_RE = /[\x00-\x1f\x7f"]/;
const DRIVE_ROOT_RE = /^[A-Za-z]:\\+$/;

/**
 * 格式化传给 Windows explorer.exe 的目录路径参数（配合 windowsVerbatimArguments: true）：
 * - 盘符根（如 W:\）不加外层双引号，避免 \" 被解析为转义引号；
 * - 非盘符根目录去尾斜杠并显式加双引号，防止路径含逗号（,）、等号（=）或空格时被 explorer.exe 误拆参数。
 */
export function formatExplorerFolderArg(folderPath) {
  if (typeof folderPath !== 'string' || folderPath.length === 0 || CONTROL_OR_QUOTE_RE.test(folderPath)) {
    return null;
  }
  if (DRIVE_ROOT_RE.test(folderPath)) {
    return `${folderPath.slice(0, 2)}\\`;
  }
  const trimmed = folderPath.replace(/\\+$/, '');
  if (trimmed.length === 0) {
    return null;
  }
  return `"${trimmed}"`;
}

function spawnDetached(exe, args, { spawnImpl = spawn, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(exe, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

function createDefaultLaunchUri(spawnImpl = spawn) {
  return function defaultLaunchUri(uri) {
    const sysRoot = resolveWindowsSystemRoot(process.env);
    return spawnDetached(path.win32.join(sysRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', uri], {
      spawnImpl,
    });
  };
}

function createDefaultLaunchFolder(spawnImpl = spawn) {
  return function defaultLaunchFolder(folderPath) {
    const explorerArg = formatExplorerFolderArg(folderPath);
    if (!explorerArg) return Promise.resolve(false);
    const sysRoot = resolveWindowsSystemRoot(process.env);
    return spawnDetached(path.win32.join(sysRoot, 'explorer.exe'), [explorerArg], {
      spawnImpl,
      windowsVerbatimArguments: true,
    });
  };
}

/**
 * 创建原生现场打开器（支持测试注入 launchUri / launchFolder / spawnImpl）。
 */
export function createSceneOpener({
  launchUri,
  launchFolder,
  spawnImpl = spawn,
} = {}) {
  const effectiveLaunchUri = launchUri ?? createDefaultLaunchUri(spawnImpl);
  const effectiveLaunchFolder = launchFolder ?? createDefaultLaunchFolder(spawnImpl);

  return async function openScene({ run, caseRecord, project }) {
    if (caseRecord) {
      const caseTitle = caseRecord?.title || '委托现场';
      const ownedWt = Array.isArray(caseRecord.workspaces)
        ? caseRecord.workspaces.find((ws) => ws && ws.kind === 'worktree')
        : null;
      const targetDir = ownedWt?.checkoutRoot || caseRecord.projectRoot || project?.root;
      const dirCheck = resolveRealLocalDir(targetDir);
      const isWorktree = Boolean(ownedWt?.checkoutRoot);
      if (!dirCheck.ok) {
        const missing = dirCheck.reason === 'missing' || dirCheck.reason === 'empty';
        return {
          kind: isWorktree ? 'worktree' : 'project',
          opened: false,
          label: `${caseTitle}（${missing ? '目录缺失' : '目录异常'}）`.slice(0, 120),
          copyId: dirCheck.normalized || targetDir || caseRecord.id || 'unbound',
          fallback: missing
            ? `目标目录不存在：${dirCheck.normalized || targetDir || ''}`
            : `目标目录不可访问：${dirCheck.normalized || targetDir || ''}`,
        };
      }
      const opened = Boolean(await effectiveLaunchFolder(dirCheck.path));
      return {
        kind: isWorktree ? 'worktree' : 'project',
        opened,
        label: `${caseTitle}（${isWorktree ? '工作树目录' : '项目根目录'}）`.slice(0, 120),
        copyId: dirCheck.path,
        ...(opened ? {} : { fallback: `无法自动打开资源管理器，请复制路径：${dirCheck.path}` }),
      };
    }

    const title = run?.title || '运行现场';

    if (run?.adapter === 'codex-gpt') {
      const isRunEphemeral =
        run.binding?.ephemeral === false
          ? false
          : run.binding?.ephemeral === true || run.input?.ephemeral === true;
      if (isRunEphemeral) {
        return {
          kind: 'desktop',
          opened: false,
          label: `${title}（临时模式）`.slice(0, 120),
          copyId: run.runId || `${project?.projectId || ''} · ${title}`.trim(),
          fallback: '临时模式运行未持久化至 Codex Desktop，无现场可打开。',
        };
      }
      const threadId = run.binding?.threadId;
      if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) {
        return {
          kind: 'desktop',
          opened: false,
          label: `${title}（Codex 线程）`.slice(0, 120),
          copyId: typeof threadId === 'string' && threadId.length > 0
            ? threadId
            : `${project?.projectId || ''} · ${title}`.trim(),
          fallback: '尚未绑定有效的 Codex 线程 ID，请在 Codex Desktop 中按项目与标题查找。',
        };
      }

      const uri = `codex://threads/${threadId}`;
      const opened = Boolean(await effectiveLaunchUri(uri));
      return {
        kind: 'desktop',
        opened,
        label: `${title}（Codex 线程）`.slice(0, 120),
        copyId: threadId,
        ...(opened ? {} : { fallback: `无法直接唤起系统协议关联，请复制线程 ID：${threadId}` }),
      };
    }

    if (resolveRunIsolation(run) === 'direct') {
      const targetDir = run?.binding?.workspace?.cwd || project?.root || run?.projectRoot;
      const rootCheck = resolveRealLocalDir(targetDir);
      if (!rootCheck.ok) {
        const missing = rootCheck.reason === 'missing' || rootCheck.reason === 'empty';
        return {
          kind: 'worktree',
          opened: false,
          label: `${title}（${missing ? '工作区目录缺失' : '工作区目录异常'}）`.slice(0, 120),
          copyId: rootCheck.normalized || targetDir || run?.runId || 'unbound',
          fallback: missing
            ? `工作区目录不存在，无法打开资源管理器：${rootCheck.normalized || targetDir || ''}`
            : `工作区目录不可访问，请手动核查：${rootCheck.normalized || targetDir || ''}`,
        };
      }
      const opened = Boolean(await effectiveLaunchFolder(rootCheck.path));
      return {
        kind: 'worktree',
        opened,
        label: `${title}（项目根目录）`.slice(0, 120),
        copyId: rootCheck.path,
        ...(opened ? {} : { fallback: `无法自动打开资源管理器，请复制路径：${rootCheck.path}` }),
      };
    }

    const rawWorktree = run?.binding?.worktree;
    const worktreeDirCheck = resolveRealLocalDir(rawWorktree);
    if (!worktreeDirCheck.ok) {
      const empty = worktreeDirCheck.reason === 'empty';
      const missing = worktreeDirCheck.reason === 'missing';
      const fallback = empty
        ? '尚未绑定本地工作树目录，无法打开资源管理器（不会回退到项目根目录）。'
        : missing
          ? `登记的工作树目录已异常缺失（不存在）：${worktreeDirCheck.normalized || rawWorktree}`
          : `工作树目录不可访问（不会回退到项目根目录）：${worktreeDirCheck.normalized || rawWorktree || ''}`;
      return {
        kind: 'worktree',
        opened: false,
        label: `${title}（${empty ? '工作树未绑定' : missing ? '工作树异常缺失' : '现场待核实'}）`.slice(0, 120),
        copyId: rawWorktree || run?.runId || 'unbound',
        fallback,
      };
    }

    const opened = Boolean(await effectiveLaunchFolder(worktreeDirCheck.path));
    return {
      kind: 'worktree',
      opened,
      label: `${title}（工作树目录）`.slice(0, 120),
      copyId: worktreeDirCheck.path,
      ...(opened ? {} : { fallback: `无法自动打开资源管理器，请复制路径：${worktreeDirCheck.path}` }),
    };
  };
}
