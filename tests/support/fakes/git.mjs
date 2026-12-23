// 轻量 Fake Git 工作区探测桩：避免单测与服务集成测试启动真实 git 进程。
import path from 'node:path';
import { createWorkspaceEngine } from '../../../src/sidecar/projects.mjs';

/**
 * 构造仅响应 `--show-toplevel` 与 `HEAD` 的伪 git 执行器。
 * 指定 repoRoot 时统一按该检出根返回（用于同仓不同子目录互斥测试）；省略时按调用 cwd 返回。
 */
export function makeFakeExecGit({
  repoRoot = null,
  headCommit = 'a'.repeat(40),
  unsupportedExitCode = 1,
} = {}) {
  return async (args, cwd) => {
    if (args.includes('--show-toplevel')) {
      const top = repoRoot ?? cwd;
      return { exitCode: 0, stdout: `${top}\n${path.join(top, '.git')}\n`, stderr: '' };
    }
    if (args.includes('HEAD')) {
      return { exitCode: 0, stdout: `${headCommit}\n`, stderr: '' };
    }
    return { exitCode: unsupportedExitCode, stdout: '', stderr: 'unsupported' };
  };
}

/**
 * 测试专用轻量内存项目映射桩（仅向 createWorkspaceEngine({ legacyRegistry }) 提供最小 resolve 接口）。
 */
export function makeTestProjectRegistry(initialProjects = null) {
  const map = new Map();
  const raw = initialProjects ? (initialProjects.projects ?? initialProjects) : {};
  const entries = Array.isArray(raw) ? raw.map((item) => [item?.projectId, item]) : Object.entries(raw);
  for (const [key, item] of entries) {
    if (!item || typeof item !== 'object') continue;
    const projectId = typeof item.projectId === 'string' && item.projectId.trim() ? item.projectId.trim() : key;
    if (!projectId) continue;
    map.set(projectId, { ...item, projectId });
  }
  return {
    resolve(projectId) {
      if (typeof projectId !== 'string' || !map.has(projectId)) {
        throw new Error(`未找到测试项目映射：${String(projectId)}`);
      }
      return map.get(projectId);
    },
    listIds() {
      return [...map.keys()];
    },
  };
}

/**
 * 创建挂载 Fake Git 探测桩的 WorkspaceEngine（保留全部真实工作区词法、归属与冲突判定逻辑）。
 */
export function makeFakeGitWorkspaceEngine({
  store = undefined,
  projects = undefined,
  legacyRegistry = undefined,
  repoRoot = null,
  headCommit = 'a'.repeat(40),
  clock = undefined,
} = {}) {
  return createWorkspaceEngine({
    ...(store !== undefined ? { store } : {}),
    legacyRegistry: legacyRegistry ?? projects ?? null,
    ...(clock !== undefined ? { clock } : {}),
    execGit: makeFakeExecGit({ repoRoot, headCommit }),
  });
}
