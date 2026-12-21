// AGY ACP 测试内部夹具（复用 tests/support/fakes/acp-proc.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import {
  createAcpConfigServer,
  createAcpRecorder,
  createFakeAcpProcess,
} from '../../support/fakes/acp-proc.mjs';

export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

export function makeFakeWorktrees(
  tmpDir,
  {
    dirtyScopedFiles = [],
    outOfScope = [],
    added = [],
    changed = ['src/app.mjs'],
    deleted = [],
    rawDiff = 'diff --git a/src/app.mjs b/src/app.mjs\n+fix\n',
    prepareFiles = [],
    prepareThrows = false,
    freezeThrows = false,
  } = {},
) {
  const runsDir = path.join(tmpDir, 'runs');
  const manager = createWorktreeManager({
    baseTempDir: tmpDir,
    runsDir,
    execGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  const createdGeminiDirs = [];
  const cleanedGeminiDirs = [];
  let prepareCalls = 0;
  let inspectCalls = 0;

  return {
    runsDir,
    createdGeminiDirs,
    cleanedGeminiDirs,
    get prepareCalls() {
      return prepareCalls;
    },
    get inspectCalls() {
      return inspectCalls;
    },
    createIsolatedGeminiDir(runId) {
      const dir = path.join(tmpDir, `gemini-${runId}`);
      fs.mkdirSync(dir);
      createdGeminiDirs.push(dir);
      return dir;
    },
    async prepareWorktree({ runId }) {
      prepareCalls += 1;
      if (prepareThrows) throw new Error('prepare failed');
      const worktreePath = path.join(tmpDir, `wt-${runId}`);
      fs.mkdirSync(worktreePath, { recursive: true });
      for (const file of prepareFiles) {
        const target = path.join(worktreePath, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content);
      }
      return {
        dirtyScopedFiles,
        worktreePath,
        baseline: {
          projectRoot: tmpDir,
          commitRef: 'base1234',
          dirtyFiles: dirtyScopedFiles,
          worktreePath,
        },
      };
    },
    async inspectChanges() {
      inspectCalls += 1;
      return { changed, added, deleted, outOfScope, rawDiff };
    },
    freezeArtifacts: freezeThrows
      ? async () => {
          throw new Error('freeze boom');
        }
      : manager.freezeArtifacts,
    freezeReport: manager.freezeReport,
    cleanupIsolatedGeminiDir(dir) {
      manager.cleanupIsolatedGeminiDir(dir);
      cleanedGeminiDirs.push(dir);
    },
  };
}

export function implementationSpec(tmpDir, runId, extraInput = {}) {
  return {
    runId,
    project: { projectId: 'agy-overseer', root: tmpDir },
    input: {
      purpose: 'implement',
      isolation: 'worktree',
      title: '实现任务',
      prompt: '请修改 src/app.mjs',
      scope: ['src/app.mjs'],
      ...extraInput,
    },
  };
}

export function directSpec(tmpDir, runId, extraInput = {}) {
  return {
    runId,
    project: { projectId: 'agy-overseer', root: tmpDir },
    input: {
      purpose: 'research',
      profile: 'agy-expert',
      isolation: 'direct',
      title: '主工作区任务',
      prompt: '请分析当前模块的核心风险',
      ...extraInput,
    },
  };
}

export function createAcpHarness(
  tmpDir,
  {
    server: serverOpts = null,
    createServer = null,
    worktrees: customWorktrees = null,
    worktreeOpts = undefined,
    recorder: customRecorder = null,
    contextOpts = undefined,
    finalEvidence = null,
    procOpts = undefined,
    onClientMsg = null,
    decorateJob = null,
    onSpawn = null,
    spawnInJob = null,
    spawnProcess = null,
    resolveExe = () => 'fake-agy.exe',
    ...adapterOpts
  } = {},
) {
  const worktrees = customWorktrees ?? makeFakeWorktrees(tmpDir, worktreeOpts);
  const recorder = customRecorder ?? createAcpRecorder(contextOpts);
  const server = createServer ? null : createAcpConfigServer(serverOpts || undefined);
  const spawns = [];
  let lastJob = null;

  const adapter = createAgyAcp({
    resolveExe,
    worktrees,
    spawnProcess:
      spawnProcess ??
      spawnInJob ??
      ((opts) => {
        const index = spawns.length;
        const activeServer = createServer ? createServer(index, opts) : server;
        const fakeJob = createFakeAcpProcess(
          (msg, io) => {
            if (onClientMsg) {
              onClientMsg(msg, io, { server: activeServer, job: fakeJob, index, opts });
              return;
            }
            activeServer.handler(msg, io);
          },
          {
            exe: 'fake-agy.exe',
            autoEndOnStdinClose: true,
            finalEvidence,
            ...(procOpts || {}),
          },
        );
        if (decorateJob) decorateJob(fakeJob, { server: activeServer, index, opts });
        lastJob = fakeJob;
        spawns.push({ options: opts, server: activeServer, job: fakeJob });
        if (onSpawn) onSpawn(opts, { server: activeServer, job: fakeJob, index });
        return fakeJob;
      }),
    ...adapterOpts,
  });

  return {
    adapter,
    server,
    recorder,
    worktrees,
    spawns,
    get lastJob() {
      return lastJob;
    },
    start(spec, ctx = recorder.ctx) {
      return adapter.start(spec, ctx);
    },
    run(spec, ctx = recorder.ctx) {
      return adapter.start(spec, ctx).done;
    },
  };
}
