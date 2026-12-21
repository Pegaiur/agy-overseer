// v4 Batch 3A 端到端集成测试：
// 覆盖 4 模板闭环、真实 Git 原树重挂与 scope 裁剪盲审、预算耗尽仍公开原文、pause 竞态与 STALE_CONTROL、
// 回合末 ask_peer/handover/深度 1/盲审阻断、真实 peer-server.mjs stdio -> HTTP /v1/peer-ask 轮内往返与父 stop 防死锁级联、
// 以及崩溃 recover() 与显式 release 解锁。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { prepareCaseContext, resolveUnifiedContext, wrapSourceContextSections } from '../../src/adapters/source-context.mjs';
import { createWorktreeManager } from '../../src/adapters/worktrees.mjs';
const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { buildInlinePeerMcpServers, buildPeerCapabilityHint, createCaseDispatcher } from '../../src/sidecar/case-dispatch.mjs';
import { createPeerAskCoordinator, isInlinePeerEnabledForMember } from '../../src/sidecar/peer.mjs';
import { createRunSignalEmitter, isValidSignalFile } from '../../src/sidecar/signals.mjs';
import { openCaseStore } from '../../src/store/case-store.mjs';
import { ERROR_CODES } from '../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../src/shared/workers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PEER_SERVER_SCRIPT = path.join(REPO_ROOT, 'src', 'mcp', 'peer-server.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function readCliFlagValue(args, flagName) {
  if (!Array.isArray(args)) return null;
  const prefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item.startsWith(prefix)) return item.slice(prefix.length);
    if (item === flagName && i + 1 < args.length) return String(args[i + 1]);
  }
  return null;
}

function delay(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

function createTempGitRepo() {
  const repoDir = makeTempDir('ovsr-v4-repo-');
  const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const v = 0;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return repoDir;
}

function createMockDriver({
  id = 'agy-acp',
  capabilities = {},
  available = true,
  reason = null,
  onStart,
}) {
  const caps = {
    adapter: id,
    role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
    stop: 'process',
    inlinePeer: id !== 'codex-gpt',
    resumeSession: true,
    memoryIsolation: id === 'hermes-acp' ? 'hermes_home' : 'none',
    supportsImages: id === 'agy-acp',
    supportsWorktree: true,
    defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
    ...capabilities,
  };
  return {
    id,
    capabilities: caps,
    async probe() {
      return {
        id,
        available,
        reason: available ? null : (reason || 'executable_not_found'),
        warnings: available ? [] : ['mock_unavailable'],
        capabilities: caps,
      };
    },
    start(spec, ctx) {
      let resolveDone;
      const done = new Promise((resolve) => { resolveDone = resolve; });
      let finished = false;
      const finish = (outcome) => {
        if (finished) return;
        finished = true;
        resolveDone(outcome);
      };
      let stopImpl = () => {
        finish({ status: 'cancelled', reason: 'cancelled_by_stop', message: 'stopped' });
      };
      const setStop = (fn) => { stopImpl = fn; };

      Promise.resolve()
        .then(() => onStart(spec, ctx, { finish, setStop }))
        .catch((err) => {
          finish({ status: 'failed', reason: 'mock_error', message: err?.message || String(err) });
        });

      return {
        done,
        stop: () => Promise.resolve(stopImpl()),
        dispose: () => {},
      };
    },
  };
}

function makeHarness({ drivers, worktreeManager = null, workersState = null, peerServerConfig = null, peerAskTimeoutMs = 90_000, instanceId = 'inst-1' } = {}) {
  const rootDir = makeTempDir('ovsr-v4-engine-');
  const dbPath = path.join(rootDir, 'overseer-v4.sqlite');
  const runsDir = path.join(rootDir, 'runs-v4');
  const signalsDir = path.join(rootDir, 'signals');
  const store = openCaseStore({ dbPath, runsDir, instanceId });
  const signals = createRunSignalEmitter({ signalsDir });
  const driverRegistry = createDriverRegistry({ drivers });
  const engine = createCaseEngine({
    store,
    driverRegistry,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals,
    runsDir,
    dataDir: rootDir,
    instanceId,
    workersState,
    peerServerConfig,
    peerAskTimeoutMs,
  });

  const cleanup = async () => {
    await engine.disposeAll({ timeoutMs: 3000 });
    await signals.flush(1000);
    store.close();
    cleanupDir(rootDir);
  };

  return { rootDir, dbPath, runsDir, signalsDir, store, signals, driverRegistry, engine, cleanup };
}

function startPeerAskHttpServer(getEngine) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/peer-ask') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const result = await getEngine().handlePeerAsk(body);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: err?.message } }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function spawnStdioMcpClient(mcpServerEntry) {
  const proc = spawn(mcpServerEntry.command, mcpServerEntry.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
  });
  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function call(method, params = {}) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function close() {
    return new Promise((resolve) => {
      try { rl.close(); } catch {}
      try { proc.stdin.end(); } catch {}
      proc.once('close', () => resolve());
      setTimeout(() => {
        try { proc.kill(); } catch {}
        resolve();
      }, 500).unref?.();
    });
  }

  return { proc, call, close };
}

test('1. 四模板完整闭环：single 自动关闭、consult 齐卷广播转 waiting、salon blind_parallel 与 sequential', async () => {
  const calls = [];
  const projectDir = makeTempDir('ovsr-v4-proj1-');
  const h = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          calls.push({ memberId: spec.memberId, phase: spec.input?.phase, prompt: spec.rawPrompt });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
            finish({
              status: 'completed',
              reportText: '同意收敛方案。\n\n```ovsr-action\n{"action":"complete","message":"done"}\n```',
            });
            return;
          }
          if (spec.input?.phase === 'salon_blind') {
            finish({
              status: 'completed',
              reportText: `盲写观点来自 ${spec.memberId}`,
            });
            return;
          }
          finish({ status: 'completed', reportText: `完成:${spec.memberId}` });
        },
      }),
      createMockDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          calls.push({ memberId: spec.memberId, phase: spec.input?.phase, prompt: spec.rawPrompt });
          await ctx.beforeSend({ threadId: `t-${spec.runId}` });
          finish({ status: 'completed', reportText: `专家意见:${spec.memberId}` });
        },
      }),
    ],
  });

  try {
    // 1a. single 模板：追加 delivery 并自动 closed
    const sRes = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-single-1',
        template: 'single',
        brief: '完成单一任务',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    assert.equal(sRes.receipt.waitId, `${sRes.receipt.caseId}.s1`);
    await h.engine.waitForIdle();
    const sCase = h.store.getCase(sRes.receipt.caseId);
    assert.equal(sCase.state, 'closed');
    assert.ok(sCase.posts.some((p) => p.kind === 'delivery'));
    assert.equal(sCase.currentV, sCase.posts.find((p) => p.kind === 'delivery').id);
    await h.signals.flush(1000);
    assert.equal(await isValidSignalFile(path.join(h.signalsDir, `${sCase.id}.s1.done`), `${sCase.id}.s1`, h.signalsDir), true);

    // 1b. consult 模板：并行 2 专家 → 唯一 broadcast → waiting
    const cRes = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-consult-1',
        template: 'consult',
        brief: '评估方案风险',
        projectPath: projectDir,
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle();
    const cCase = h.store.getCase(cRes.receipt.caseId);
    assert.equal(cCase.state, 'waiting');
    const cSolicit = cCase.posts.find((p) => p.kind === 'solicit');
    const cBroadcast = cCase.posts.find((p) => p.kind === 'broadcast' && p.refPostId === cSolicit.id);
    assert.ok(cBroadcast);
    assert.equal(cBroadcast.payload.replies.length, 2);

    // 1c. salon blind_parallel：首轮盲写互不可见 → 汇合公开 → 交替发言直到 complete
    const salBlind = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-salon-blind-1',
        template: 'salon',
        startMode: 'blind_parallel',
        maxRuns: 6,
        brief: '讨论架构权衡',
        projectPath: projectDir,
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle();
    const sbCase = h.store.getCase(salBlind.receipt.caseId);
    assert.equal(sbCase.state, 'waiting');
    assert.equal(sbCase.reason, 'salon_completed');
    const blindBc = sbCase.posts.find((p) => p.kind === 'broadcast');
    assert.ok(blindBc);
    assert.equal(blindBc.payload.replies.length, 2);
    // 首轮盲写时不应看到对方观点
    const blindPrompts = calls.filter((c) => c.phase === 'salon_blind');
    assert.equal(blindPrompts.length, 2);
    for (const bp of blindPrompts) {
      assert.equal(bp.prompt.includes('盲写观点来自'), false);
    }
    // 第二轮 s1/s2 发言均可见首轮汇合原文
    const s2Turn = calls.find((c) => c.memberId === 's2' && c.phase === 'salon_turn');
    assert.ok(s2Turn);
    assert.ok(s2Turn.prompt.includes('盲写观点来自 s1'));
    assert.ok(s2Turn.prompt.includes('盲写观点来自 s2'));

    // 1d. salon sequential：顺序发言直到 s2 返回 complete
    calls.length = 0;
    const salSeq = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-salon-seq-1',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: '顺序讨论接口命名',
        projectPath: projectDir,
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle();
    const sqCase = h.store.getCase(salSeq.receipt.caseId);
    assert.equal(sqCase.state, 'waiting');
    assert.equal(sqCase.reason, 'salon_completed');
    assert.deepEqual(calls.map((c) => c.memberId), ['s1', 's2']);
  } finally {
    await h.cleanup();
    cleanupDir(projectDir);
  }
});

test('2. 真实 Git 仓库：I1(worktree W) → V1(scope 裁剪) → R1/R2 独立盲审（齐卷前屏蔽）→ I2 重挂原树 W（保留未提交改动）→ V2', async () => {
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-v4-wt-');
  let worktreeManager;
  let capturedW = null;
  let i2AttachSeen = null;
  let i2PromptSeen = '';
  let releaseR2;
  const r2Gate = new Promise((resolve) => { releaseR2 = resolve; });
  let r1Prompt = '';
  let r2Prompt = '';
  let r1Settled = false;

  const h = makeHarness({
    worktreeManager: null,
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (spec.memberId === 'author' && spec.input?.phase === 'implement') {
            capturedW = wtPath;
            // 在 scope=['src'] 内修改 app.mjs 并新增 src/uncommitted.mjs，同时在 scope 外改 README.md
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
            fs.writeFileSync(path.join(wtPath, 'src', 'uncommitted.mjs'), 'export const keepMe = true;\n', 'utf8');
            fs.writeFileSync(path.join(wtPath, 'README.md'), '# OUT_OF_SCOPE_SECRET\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'AUTHOR_PRIVATE_REPORT_SECRET_V1' });
            return;
          }
          if (spec.memberId === 'author' && spec.input?.phase === 'rework') {
            i2AttachSeen = spec.workspaceAttach;
            i2PromptSeen = spec.rawPrompt;
            // 验证原树 W 的未提交改动仍完整保留
            assert.equal(wtPath.toLowerCase(), capturedW.toLowerCase());
            assert.equal(fs.existsSync(path.join(wtPath, 'src', 'uncommitted.mjs')), true);
            assert.equal(fs.readFileSync(path.join(wtPath, 'src', 'uncommitted.mjs'), 'utf8'), 'export const keepMe = true;\n');
            // 增量修改产出 V2
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: '返工完成，交付 V2' });
            return;
          }
          if (spec.memberId === 'r1') {
            r1Prompt = spec.rawPrompt;
            finish({ status: 'completed', reportText: 'BLIND_R1_SECRET_FINDING: 需要修改 src/app.mjs 为 v = 2' });
            r1Settled = true;
            return;
          }
          if (spec.memberId === 'r2') {
            r2Prompt = spec.rawPrompt;
            await r2Gate;
            finish({ status: 'completed', reportText: 'BLIND_R2_SECRET_FINDING: 建议同步检查边界条件，需要修改' });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: h.runsDir });
  // 通过重新构建 engine 注入真实 worktreeManager
  const engine = createCaseEngine({
    store: h.store,
    driverRegistry: h.driverRegistry,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals: h.signals,
    runsDir: h.runsDir,
    dataDir: h.rootDir,
    instanceId: 'inst-1',
  });

  try {
    const startRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-rl-real-1',
        template: 'review_loop',
        brief: '实现并盲审 src/app.mjs 升级',
        projectPath: repoDir,
        workspace: { mode: 'worktree', scope: ['src'] },
        maxRuns: 4,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    const caseId = startRes.receipt.caseId;

    // 等待 R1 已完成且 R2 尚未结束（盲审进行中）
    await waitFor(() => {
      const c = h.store.getCase(caseId, { viewer: 'external' });
      return r1Settled && c.runs.some((r) => r.memberId === 'r1' && r.status === 'completed');
    }, { label: 'r1 completed while r2 running' });

    // 校验盲审可见性：详情、列表、单 Run、产物切片全部屏蔽 R1 正文与预览！
    const midCase = h.store.getCase(caseId, { viewer: 'external' });
    assert.equal(midCase.blindReviewPending, true);
    const r1RunView = h.store.getRun(midCase.runs.find((r) => r.memberId === 'r1').id, { viewer: 'external' });
    assert.equal(r1RunView.blindPending, true);
    assert.equal(r1RunView.preview, null);
    assert.equal(r1RunView.reportPreview, null);
    const r1ListHit = h.store.listRuns({ caseId, viewer: 'external' }).runs.find((r) => r.memberId === 'r1');
    assert.equal(r1ListHit.blindPending, true);
    assert.equal(r1ListHit.preview, null);
    const r1ReplyPost = midCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
    assert.equal(r1ReplyPost.blindPending, true);
    assert.equal(JSON.stringify(r1ReplyPost).includes('BLIND_R1_SECRET_FINDING'), false);
    const r1Art = h.store.readArtifact({ runId: r1RunView.id, kind: 'report', viewer: 'external' });
    assert.equal(r1Art.blindPending, true);
    assert.equal(r1Art.content, null);
    const r1PostArt = h.store.readArtifact({ postId: r1ReplyPost.id, kind: 'report', viewer: 'external' });
    assert.equal(r1PostArt.blindPending, true);
    assert.equal(r1PostArt.content, null);

    // 校验 scope 裁剪与作者私密报告零泄漏给盲审者
    assert.ok(r1Prompt.includes('src/app.mjs'));
    assert.ok(r1Prompt.includes('src/uncommitted.mjs'));
    assert.equal(r1Prompt.includes('OUT_OF_SCOPE_SECRET'), false);
    assert.equal(r1Prompt.includes('AUTHOR_PRIVATE_REPORT_SECRET_V1'), false);
    assert.ok(r1Prompt.includes('README.md')); // 仅披露路径
    assert.equal(r2Prompt.includes('BLIND_R1_SECRET_FINDING'), false);

    // 检查 V1 files.json 确已严格裁剪
    const v1Post = midCase.posts.find((p) => p.kind === 'delivery');
    const filesJson = JSON.parse(fs.readFileSync(v1Post.payload.filesPath, 'utf8'));
    assert.deepEqual(filesJson.changed, ['src/app.mjs']);
    assert.deepEqual(filesJson.added, ['src/uncommitted.mjs']);
    assert.deepEqual(filesJson.outOfScope, ['README.md']);

    // 放行 R2 → 齐卷公开 → 自动触发 I2 重挂原树 W → 产出 V2
    releaseR2();
    await engine.waitForIdle({ timeoutMs: 8000 });

    const finalCase = h.store.getCase(caseId, { viewer: 'external' });
    assert.equal(finalCase.state, 'waiting');
    assert.equal(finalCase.reason, 'rework_completed');
    assert.equal(finalCase.blindReviewPending, false);
    assert.ok(i2AttachSeen);
    assert.equal(i2AttachSeen.worktreePath.toLowerCase(), capturedW.toLowerCase());
    assert.ok(i2PromptSeen.includes('BLIND_R1_SECRET_FINDING'));
    assert.ok(i2PromptSeen.includes('BLIND_R2_SECRET_FINDING'));

    const deliveries = finalCase.posts.filter((p) => p.kind === 'delivery');
    assert.equal(deliveries.length, 2);
    assert.equal(finalCase.currentV, deliveries[1].id);
    const v2Diff = fs.readFileSync(deliveries[1].payload.diffPath, 'utf8');
    assert.ok(v2Diff.includes('export const v = 2;'));
    assert.equal(v2Diff.includes('OUT_OF_SCOPE_SECRET'), false);
    // 主仓库未受任何污染
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'app.mjs'), 'utf8'), 'export const v = 0;\n');
    // 齐卷后 R1 产物正常可见
    const r1ArtAfter = h.store.readArtifact({ runId: r1RunView.id, kind: 'report', viewer: 'external' });
    assert.equal(r1ArtAfter.blindPending, false);
    assert.ok(r1ArtAfter.content.includes('BLIND_R1_SECRET_FINDING'));
  } finally {
    await engine.disposeAll({ timeoutMs: 3000 });
    await h.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(repoDir);
  }
});

test('3. 关键反例：最后一份答卷恰好耗尽预算（remaining_runs === 0）仍写入齐卷广播并转 waiting 公开原文', async () => {
  const projectDir = makeTempDir('ovsr-v4-budget-');
  const h = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: '交付 V1' });
            return;
          }
          finish({ status: 'completed', reportText: `来自 ${spec.memberId} 的阻断意见：需要修改` });
        },
      }),
    ],
  });

  try {
    // I1(1) + R1(1) + R2(1) = 3，maxReworks=1 但 maxRuns=3 导致末答耗尽 remaining_runs === 0
    const res = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-budget-zero-1',
        template: 'review_loop',
        brief: '验证零预算仍公开齐卷原文',
        projectPath: projectDir,
        maxRuns: 3,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle();
    const c = h.store.getCase(res.receipt.caseId, { viewer: 'external' });
    assert.equal(c.remainingRuns, 0);
    assert.equal(c.state, 'waiting');
    assert.equal(c.reason, 'budget_exhausted');
    assert.equal(c.blindReviewPending, false);
    const bc = c.posts.find((p) => p.kind === 'broadcast' && p.refPostId === c.currentQ);
    assert.ok(bc);
    assert.equal(bc.payload.replies.length, 2);
    assert.ok(JSON.stringify(bc).includes('来自 r1 的阻断意见'));
    assert.ok(JSON.stringify(bc).includes('来自 r2 的阻断意见'));
    // 未启动 I2
    assert.equal(c.runs.filter((r) => r.input?.phase === 'rework').length, 0);
  } finally {
    await h.cleanup();
    cleanupDir(projectDir);
  }
});

test('4. 竞态：pause 先于末答保持封存不返工、汇合先于 pause 保留广播拦截未发返工、close vs resume 互拒 STALE_CONTROL', async () => {
  const projectDir = makeTempDir('ovsr-v4-race-a-');
  const projectDirB = makeTempDir('ovsr-v4-race-b-');
  let releaseR2CaseA;
  const r2GateA = new Promise((r) => { releaseR2CaseA = r; });
  let r1DoneA = false;
  let i2LaunchedB = false;

  const h = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'author' && spec.input?.phase === 'rework') {
            i2LaunchedB = true;
            finish({ status: 'completed', reportText: 'SHOULD_NOT_RUN' });
            return;
          }
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          if (spec.caseId === caseAId && spec.memberId === 'r1') {
            finish({ status: 'completed', reportText: 'CASE_A_R1_SECRET 需要修改' });
            r1DoneA = true;
            return;
          }
          if (spec.caseId === caseAId && spec.memberId === 'r2') {
            await r2GateA;
            finish({ status: 'completed', reportText: 'CASE_A_R2_SECRET 需要修改' });
            return;
          }
          finish({ status: 'completed', reportText: `CASE_B_${spec.memberId} 需要修改` });
        },
      }),
    ],
  });

  let caseAId = null;
  try {
    // 4a. pause 先于末答：只存答卷，不自动公开/返工
    const aRes = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-race-a',
        template: 'review_loop',
        brief: 'pause 先于末答测试',
        projectPath: projectDir,
        maxRuns: 4,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    caseAId = aRes.receipt.caseId;
    await waitFor(() => r1DoneA, { label: 'caseA r1 done' });
    const midA = h.store.getCase(caseAId, { viewer: 'external' });
    await h.engine.controlCase({
      input: { action: 'pause', requestId: 'req-pause-a', caseId: caseAId, expectedRevision: midA.revision, reason: 'host_paused' },
    });
    releaseR2CaseA();
    await h.engine.waitForIdle();

    const afterA = h.store.getCase(caseAId, { viewer: 'external' });
    assert.equal(afterA.state, 'waiting');
    assert.equal(afterA.reason, 'host_paused');
    assert.equal(afterA.blindReviewPending, true);
    assert.equal(afterA.posts.filter((p) => p.kind === 'broadcast').length, 0);
    assert.equal(afterA.posts.filter((p) => p.kind === 'reply').length, 2);
    assert.equal(afterA.posts.filter((p) => p.kind === 'reply').every((p) => p.blindPending === true), true);
    assert.equal(afterA.runs.filter((r) => r.input?.phase === 'rework').length, 0);

    // 4b. 汇合先于 pause：通过拦截 scheduleLaunchBatch 后 pause（或在 microtask 间隙 pause）保留广播且拦截未发 I2
    const origReserve = h.store.reserveRuns.bind(h.store);
    let pausedOnI2Reserve = false;
    const caseBStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-race-b',
        template: 'review_loop',
        brief: '汇合先于 pause 测试',
        projectPath: projectDirB,
        maxRuns: 4,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    const caseBId = caseBStart.receipt.caseId;
    // 在 I2 刚被 reserveRuns 预留、尚未微任务启动前立即模拟并发 pause 抵达
    h.store.reserveRuns = (args) => {
      const result = origReserve(args);
      if (args.caseId === caseBId && args.runs?.some((r) => r.input?.phase === 'rework') && !pausedOnI2Reserve) {
        pausedOnI2Reserve = true;
        const snap = h.store.getCase(caseBId, { viewer: 'internal_gather' });
        h.store.controlCase({
          input: { action: 'pause', requestId: 'req-pause-b-after-gather', caseId: caseBId, expectedRevision: snap.revision, reason: 'paused_after_gather' },
        });
      }
      return result;
    };
    await h.engine.waitForIdle();
    h.store.reserveRuns = origReserve;

    assert.equal(pausedOnI2Reserve, true);
    assert.equal(i2LaunchedB, false);
    const afterB = h.store.getCase(caseBId, { viewer: 'external' });
    assert.equal(afterB.state, 'waiting');
    assert.equal(afterB.blindReviewPending, false);
    assert.equal(afterB.posts.filter((p) => p.kind === 'broadcast').length, 1);
    const cancelledI2 = afterB.runs.find((r) => r.input?.phase === 'rework');
    assert.ok(cancelledI2);
    assert.equal(cancelledI2.status, 'cancelled');
    assert.equal(cancelledI2.reason, 'cancelled_before_send');
    assert.equal(afterB.remainingRuns, 1); // 未发返工额度已准确退回

    // 4c. close(acceptVersion) 与 resume(rework) 同 revision 竞争互拒 STALE_CONTROL
    const staleRev = afterB.revision;
    const v1PostId = afterB.currentV;
    await h.engine.controlCase({
      input: {
        action: 'close',
        requestId: 'req-close-b',
        caseId: caseBId,
        expectedRevision: staleRev,
        acceptVersion: v1PostId,
      },
    });
    await assert.rejects(
      () => h.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-resume-stale-b',
          caseId: caseBId,
          expectedRevision: staleRev,
          next: 'rework',
        },
      }),
      (err) => err?.code === ERROR_CODES.STALE_CONTROL,
    );
  } finally {
    await h.cleanup();
    cleanupDir(projectDir);
    cleanupDir(projectDirB);
  }
});

test('5. 回合末直连：ask_peer(预留 N+1/回归/失败退回)、handover(同树停稳交棒)、深度 1 拒绝与盲审阻断', async () => {
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-v4-peer-wt-');
  let returnPrompt = '';
  let handoverAttach = null;
  let stepMode = 'ask_ok';

  const h = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (stepMode === 'ask_ok') {
            if (spec.memberId === 'm1' && spec.input?.phase === 'single') {
              finish({
                status: 'completed',
                reportText: '先求助两位同伴。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2","m3"],"question":"请核对并发边界"}\n```',
              });
              return;
            }
            if (spec.memberId === 'm2' || spec.memberId === 'm3') {
              finish({ status: 'completed', reportText: `同伴 ${spec.memberId} 答复：安全` });
              return;
            }
            if (spec.memberId === 'm1' && spec.input?.phase === 'ask_return') {
              returnPrompt = spec.rawPrompt;
              finish({ status: 'completed', reportText: '已收到两位答复并完成闭环。' });
              return;
            }
          }
          if (stepMode === 'ask_depth') {
            if (spec.memberId === 'm1' && spec.input?.phase === 'single') {
              finish({
                status: 'completed',
                reportText: '发起求助。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"递归测试"}\n```',
              });
              return;
            }
            if (spec.memberId === 'm2') {
              // 答疑者试图再 ask_peer → 应被深度 1 拒绝并保留原文
              finish({
                status: 'completed',
                reportText: '试图嵌套求助。\n\n```ovsr-action\n{"action":"ask_peer","to":["m3"],"question":"违规嵌套"}\n```',
              });
              return;
            }
          }
          if (stepMode === 'handover') {
            const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
            if (spec.memberId === 'm1') {
              fs.writeFileSync(path.join(wtPath, 'src', 'baton.txt'), 'from-m1', 'utf8');
              await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
              finish({
                status: 'completed',
                reportText: '完成前半段。\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"请接续收尾"}\n```',
              });
              return;
            }
            if (spec.memberId === 'm2') {
              handoverAttach = spec.workspaceAttach;
              assert.equal(fs.readFileSync(path.join(wtPath, 'src', 'baton.txt'), 'utf8'), 'from-m1');
              await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
              finish({ status: 'completed', reportText: '已接棒完成收尾。' });
              return;
            }
          }
          if (stepMode === 'blind_block') {
            if (spec.memberId === 'author') {
              finish({ status: 'completed', reportText: 'V1' });
              return;
            }
            finish({
              status: 'completed',
              reportText: '盲审期间试图私聊作者。\n\n```ovsr-action\n{"action":"ask_peer","to":["author"],"question":"盲审偷看"}\n```',
            });
            return;
          }
          if (stepMode === 'malformed') {
            finish({
              status: 'completed',
              reportText: '正文原文保留。\n\n```ovsr-action\n{bad json\n```',
            });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: h.runsDir });
  const engine = createCaseEngine({
    store: h.store,
    driverRegistry: h.driverRegistry,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals: h.signals,
    runsDir: h.runsDir,
    dataDir: h.rootDir,
    instanceId: 'inst-1',
  });

  try {
    // 5a. ask_peer 问 2 人：预扣 2+1，收齐写广播并消费 return_holds 回到 m1
    const origAskEngine = createCaseEngine({
      store: h.store,
      driverRegistry: createDriverRegistry({
        drivers: [
          createMockDriver({
            id: 'agy-acp',
            onStart: async (spec, _ctx, { finish }) => {
              if (spec.memberId === 'm1' && !spec.input?.askPostId) {
                finish({
                  status: 'completed',
                  reportText: '需要问两人。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2","m3"],"question":"核实接口"}\n```',
                });
                return;
              }
              if (spec.memberId === 'm2' || spec.memberId === 'm3') {
                finish({ status: 'completed', reportText: `REPLY_${spec.memberId}` });
                return;
              }
              returnPrompt = spec.rawPrompt;
              finish({
                status: 'completed',
                reportText: '已完成。\n\n```ovsr-action\n{"action":"complete"}\n```',
              });
            },
          }),
        ],
      }),
      worktreeManager,
      contextBuilder: CASE_CONTEXT_BUILDER,
      signals: h.signals,
      runsDir: h.runsDir,
      dataDir: h.rootDir,
      instanceId: 'inst-1',
    });
    const pCaseRes = await origAskEngine.startCase({
      input: {
        action: 'start',
        requestId: 'req-ask-hold-exact',
        template: 'salon',
        startMode: 'sequential',
        brief: '精准验证 N+1 预扣',
        projectPath: repoDir,
        maxRuns: 4,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2', 'm3'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m3'] },
          { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await origAskEngine.waitForIdle();
    const pCase = h.store.getCase(pCaseRes.receipt.caseId, { viewer: 'external' });
    assert.equal(pCase.remainingRuns, 0);
    assert.deepEqual(pCase.returnHolds, {});
    assert.ok(pCase.posts.some((p) => p.kind === 'ask' && p.toMembers.length === 2));
    assert.ok(returnPrompt.includes('REPLY_m2'));
    assert.ok(returnPrompt.includes('REPLY_m3'));
    assert.ok(returnPrompt.includes('{"action":"complete"}'));
    assert.ok(returnPrompt.includes('ask_human'));
    assert.ok(returnPrompt.includes('首行仅 ```ovsr-action，换行写'));
    assert.equal(returnPrompt.includes('```ovsr-action {"action":"complete"}'), false);
    await origAskEngine.disposeAll({ timeoutMs: 1000 });

    // 5a-refund: 问 2 人但预留后暂停，未启动子 Run 与 returnHold 准确退回
    const refundEngine = createCaseEngine({
      store: h.store,
      driverRegistry: createDriverRegistry({
        drivers: [
          createMockDriver({
            id: 'agy-acp',
            onStart: async (spec, _ctx, { finish }) => {
              finish({
                status: 'completed',
                reportText: '问两人。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2","m3"],"question":"暂停退回"}\n```',
              });
            },
          }),
        ],
      }),
      worktreeManager,
      contextBuilder: CASE_CONTEXT_BUILDER,
      signals: h.signals,
      runsDir: h.runsDir,
      dataDir: h.rootDir,
      instanceId: 'inst-1',
    });
    const origReserve = h.store.reserveRuns.bind(h.store);
    let pausedOnAsk = false;
    h.store.reserveRuns = (args) => {
      const r = origReserve(args);
      if ((args.returnHoldForPostId || args.returnHoldCount > 0) && !pausedOnAsk) {
        pausedOnAsk = true;
        const cSnap = h.store.getCase(args.caseId, { viewer: 'internal_gather' });
        h.store.controlCase({
          input: { action: 'pause', requestId: 'req-pause-ask-refund', caseId: args.caseId, expectedRevision: cSnap.revision },
        });
      }
      return r;
    };
    const rCaseRes = await refundEngine.startCase({
      input: {
        action: 'start',
        requestId: 'req-ask-refund-1',
        template: 'salon',
        startMode: 'sequential',
        brief: 'pause 退回 N+1',
        projectPath: repoDir,
        maxRuns: 4,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2', 'm3'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await refundEngine.waitForIdle();
    h.store.reserveRuns = origReserve;
    const rCase = h.store.getCase(rCaseRes.receipt.caseId);
    assert.equal(rCase.remainingRuns, 3); // 初始 m1 耗 1，N+1=3 全部退回
    assert.deepEqual(rCase.returnHolds, {});
    await refundEngine.disposeAll({ timeoutMs: 1000 });

    // 5b. 深度 1 拒绝
    stepMode = 'ask_depth';
    const dEngine = createCaseEngine({
      store: h.store,
      driverRegistry: createDriverRegistry({
        drivers: [
          createMockDriver({
            id: 'agy-acp',
            onStart: async (spec, _ctx, { finish }) => {
              if (spec.memberId === 'm1' && !spec.input?.askPostId) {
                finish({
                  status: 'completed',
                  reportText: '求助 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"一层"}\n```',
                });
                return;
              }
              if (spec.memberId === 'm2') {
                finish({
                  status: 'completed',
                  reportText: '答疑者违规再求助。\n\n```ovsr-action\n{"action":"ask_peer","to":["m3"],"question":"二层"}\n```',
                });
                return;
              }
              finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
            },
          }),
        ],
      }),
      worktreeManager,
      contextBuilder: CASE_CONTEXT_BUILDER,
      signals: h.signals,
      runsDir: h.runsDir,
      dataDir: h.rootDir,
      instanceId: 'inst-1',
    });
    const dRes = await dEngine.startCase({
      input: {
        action: 'start',
        requestId: 'req-depth-1',
        template: 'salon',
        startMode: 'sequential',
        brief: '深度 1 测试',
        projectPath: repoDir,
        maxRuns: 5,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m3'] },
          { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await dEngine.waitForIdle();
    const dCase = h.store.getCase(dRes.receipt.caseId);
    assert.equal(dCase.state, 'waiting');
    assert.equal(dCase.reason, 'peer_depth_exceeded');
    const m2Reply = dCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'm2');
    assert.equal(m2Reply.payload.actionError.code, 'peer_depth_exceeded');
    assert.equal(dCase.runs.some((r) => r.memberId === 'm3'), false);
    await dEngine.disposeAll({ timeoutMs: 1000 });

    // 5c. handover 同工作树停稳交棒
    stepMode = 'handover';
    const hoEngine = createCaseEngine({
      store: h.store,
      driverRegistry: createDriverRegistry({
        drivers: [
          createMockDriver({
            id: 'agy-acp',
            onStart: async (spec, ctx, { finish }) => {
              const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
              if (spec.memberId === 'm1') {
                fs.writeFileSync(path.join(wtPath, 'src', 'baton.txt'), 'from-m1', 'utf8');
                await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
                finish({
                  status: 'completed',
                  reportText: '交棒给 m2。\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"请接续收尾"}\n```',
                });
                return;
              }
              if (spec.input?.phase === 'handover') {
                handoverAttach = spec.workspaceAttach;
                assert.equal(fs.readFileSync(path.join(wtPath, 'src', 'baton.txt'), 'utf8'), 'from-m1');
                await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
                finish({ status: 'completed', reportText: 'm2 接棒完成。' });
                return;
              }
              finish({ status: 'completed', reportText: '通过，无需修改。' });
            },
          }),
        ],
      }),
      worktreeManager,
      contextBuilder: CASE_CONTEXT_BUILDER,
      signals: h.signals,
      runsDir: h.runsDir,
      dataDir: h.rootDir,
      instanceId: 'inst-1',
    });
    const hoRes = await hoEngine.startCase({
      input: {
        action: 'start',
        requestId: 'req-handover-wt-1',
        template: 'review_loop',
        brief: '同树交棒验证',
        projectPath: repoDir,
        workspace: { mode: 'worktree' },
        maxRuns: 3,
        members: [
          { id: 'm1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['m2'] },
          { id: 'm2', role: 'reviewer', profile: 'worker', purpose: 'implement', access: 'write' },
        ],
      },
    });
    await hoEngine.waitForIdle();
    const hoCase = h.store.getCase(hoRes.receipt.caseId);
    assert.ok(handoverAttach, `handoverAttach missing; case=${JSON.stringify({ state: hoCase.state, reason: hoCase.reason, posts: hoCase.posts.map((p) => ({ kind: p.kind, from: p.fromMember, err: p.payload?.actionError })), runs: hoCase.runs.map((r) => ({ m: r.memberId, s: r.status, r: r.reason })) })}`);
    assert.ok(hoCase.posts.some((p) => p.kind === 'handover' && p.fromMember === 'm1'));
    await hoEngine.disposeAll({ timeoutMs: 1000 });

    // 5d. 盲审阻断与畸形动作原文保留转 waiting
    stepMode = 'blind_block';
    const bRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-blind-block-1',
        template: 'review_loop',
        brief: '盲审禁止互通',
        projectPath: repoDir,
        maxRuns: 4,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['r1'] },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['author'] },
        ],
      },
    });
    await engine.waitForIdle();
    const bCase = h.store.getCase(bRes.receipt.caseId);
    const r1Reply = bCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
    assert.equal(r1Reply.payload.actionError.code, 'blind_review_blocked');
    assert.equal(bCase.posts.filter((p) => p.kind === 'ask').length, 0);

    stepMode = 'malformed';
    const mRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-malformed-1',
        template: 'single',
        brief: '畸形动作保留原文',
        projectPath: repoDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await engine.waitForIdle();
    const mCase = h.store.getCase(mRes.receipt.caseId);
    assert.equal(mCase.state, 'waiting');
    assert.equal(mCase.reason, 'invalid_action');
    const deliv = mCase.posts.find((p) => p.kind === 'delivery');
    assert.equal(deliv.payload.rawReport, undefined);
    assert.equal(deliv.payload.body, undefined);
    assert.equal(deliv.payload.text, undefined);
    assert.ok(deliv.payload.preview.includes('正文原文保留'));
    assert.equal(deliv.payload.actionError.executed, false);
    const malArt = h.store.readArtifact({ runId: deliv.sourceRunId, kind: 'report' });
    assert.ok(malArt.content.includes('正文原文保留'));
    assert.ok(malArt.content.includes('{bad json'));
  } finally {
    await engine.disposeAll({ timeoutMs: 3000 });
    await h.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(repoDir);
  }
});

test('6. 轮内 peer-mcp 完整往返（真实 stdio peer-server.mjs → HTTP /v1/peer-ask）、速返/超时迟答归档与父 stop 防死锁级联', async () => {
  const projectDir = makeTempDir('ovsr-v4-inline-');
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(() => engineRef);
  let capturedMcpEntry = null;
  let capturedPeerArgs = null;
  let releaseLateChild = null;
  let lateChildStarted = false;
  let childStoppedByCascade = false;
  let parentStopped = false;
  let parentMode = 'roundtrip';
  let releaseParentWait = null;

  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      slots: { worker: { inlinePeer: true } },
    }),
    { source: 'file' },
  );

  const h = makeHarness({
    workersState: inlineWorkersState,
    peerAskTimeoutMs: 120,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-1',
    },
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        capabilities: { stop: 'process', inlinePeer: true },
        onStart: async (spec, ctx, { finish, setStop }) => {
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            capturedMcpEntry = spec.mcpServers?.[0] ?? null;
            capturedPeerArgs = spec.mcpServers?.[0]?.args ?? null;
            assert.ok(capturedMcpEntry, 'inline 模式且满足全部条件时必须注入 ovsr-peer mcpServers');
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });

            setStop(() => {
              parentStopped = true;
              releaseParentWait?.();
              finish({ status: 'cancelled', reason: 'parent_stopped' });
            });

            if (parentMode === 'roundtrip') {
              const client = spawnStdioMcpClient(capturedMcpEntry);
              try {
                const init = await client.call('initialize', { protocolVersion: '2025-11-25' });
                assert.equal(init.result.serverInfo.name, 'ovsr-peer');
                const tools = await client.call('tools/list', {});
                assert.deepEqual(tools.result.tools.map((t) => t.name), ['ask_peer']);

                // 6a. 完整往返：经 stdio -> HTTP /v1/peer-ask -> 子 Run m2 原答返回
                const okResp = await client.call('tools/call', {
                  name: 'ask_peer',
                  arguments: { to: 'm2', question: '请返回契约字段' },
                });
                assert.equal(okResp.result.isError, false);
                assert.ok(okResp.result.structuredContent.reply.includes('INLINE_ANSWER_FROM_M2'));

                // 6b. 额度不足速返（maxRuns=2，m1 扣 1 + m2 扣 1 后剩余 0）
                const exhaustedResp = await client.call('tools/call', {
                  name: 'ask_peer',
                  arguments: { to: 'm2', question: '第二次应该额度不足' },
                });
                assert.equal(exhaustedResp.result.isError, true);
                assert.equal(exhaustedResp.result.structuredContent.error.code, 'BUDGET_EXHAUSTED');

                // 6c. 非白名单主持工具调用直接拒绝
                const badTool = await client.call('tools/call', { name: 'overseer_dispatch', arguments: {} });
                assert.equal(badTool.result.isError, true);
                assert.equal(badTool.result.structuredContent.error.code, 'UNSUPPORTED_TOOL');
              } finally {
                await client.close();
              }
              finish({ status: 'completed', reportText: '轮内问答完毕。\n\n```ovsr-action\n{"action":"complete"}\n```' });
              return;
            }

            if (parentMode === 'busy') {
              const client = spawnStdioMcpClient(capturedMcpEntry);
              try {
                await client.call('initialize', { protocolVersion: '2025-11-25' });
                const busyResp = await client.call('tools/call', {
                  name: 'ask_peer',
                  arguments: { to: 'm2', question: '目标忙速返' },
                });
                assert.equal(busyResp.result.isError, true);
                assert.equal(busyResp.result.structuredContent.error.code, ERROR_CODES.BUSY);
              } finally {
                await client.close();
              }
              finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
              return;
            }

            if (parentMode === 'timeout') {
              const client = spawnStdioMcpClient(capturedMcpEntry);
              try {
                await client.call('initialize', { protocolVersion: '2025-11-25' });
                const tResp = await client.call('tools/call', {
                  name: 'ask_peer',
                  arguments: { to: 'm2', question: '触发超时' },
                });
                assert.equal(tResp.result.isError, true);
                assert.equal(tResp.result.structuredContent.error.code, 'PEER_TIMEOUT');
              } finally {
                await client.close();
              }
              // 等待迟答子 Run 完成归档
              releaseLateChild?.();
              await delay(80);
              finish({ status: 'completed', reportText: 'timeout handled\n\n```ovsr-action\n{"action":"complete"}\n```' });
              return;
            }

            if (parentMode === 'stop_cascade') {
              // 通过 HTTP 并发等待子 Run，验证父 Run 被 stop 时绝不死锁 runQueues 且级联中断子 Run
              const runId = spec.runId;
              const peerToken = readCliFlagValue(capturedPeerArgs, '--peer-token');
              const askPromise = engineRef.handlePeerAsk({
                instanceId: 'inst-1',
                runId,
                peerToken,
                to: 'm2',
                question: '父停子随',
                timeoutMs: 10_000,
              });
              await waitFor(() => lateChildStarted, { label: 'child started' });
              const waitGate = new Promise((r) => { releaseParentWait = r; });
              const res = await askPromise;
              assert.equal(res.ok, false);
              assert.equal(res.error.code, 'PARENT_STOPPED');
              await waitGate;
              return;
            }
          }

          if (spec.memberId === 'm2') {
            if (parentMode === 'busy') {
              await new Promise((r) => setTimeout(r, 300));
              finish({ status: 'completed', reportText: 'm2 busy done' });
              return;
            }
            if (parentMode === 'timeout') {
              lateChildStarted = true;
              await new Promise((r) => { releaseLateChild = r; });
              finish({ status: 'completed', reportText: 'LATE_REPLY_ARCHIVED_ONLY' });
              return;
            }
            if (parentMode === 'stop_cascade') {
              lateChildStarted = true;
              setStop(() => {
                childStoppedByCascade = true;
                finish({ status: 'cancelled', reason: 'parent_stopped' });
              });
              return;
            }
            finish({ status: 'completed', reportText: 'INLINE_ANSWER_FROM_M2: schema v5' });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  engineRef = h.engine;

  try {
    // 6a & 6b & 6c
    parentMode = 'roundtrip';
    const r1 = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-inline-rt-1',
        template: 'salon',
        startMode: 'sequential',
        peerMode: 'inline',
        maxRuns: 2,
        brief: '轮内往返测试',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const c1 = h.store.getCase(r1.receipt.caseId);
    assert.equal(c1.state, 'waiting');
    assert.equal(c1.reason, 'salon_completed');
    assert.equal(c1.remainingRuns, 0);

    // 6d. 目标忙速返（blind_parallel 让 m1、m2 同时在途）
    parentMode = 'busy';
    const rBusy = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-inline-busy-1',
        template: 'consult',
        peerMode: 'inline',
        maxRuns: 5,
        brief: '目标忙测试',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    assert.ok(rBusy.receipt.caseId);

    // 6e. 超时迟答仅归档 reply 不推进父任务
    parentMode = 'timeout';
    lateChildStarted = false;
    const rTo = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-inline-timeout-1',
        template: 'salon',
        startMode: 'sequential',
        peerMode: 'inline',
        maxRuns: 4,
        brief: '超时迟答归档测试',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const cTo = h.store.getCase(rTo.receipt.caseId);
    const lateReplyPost = cTo.posts.find((p) => p.kind === 'reply' && String(p.payload?.preview).includes('LATE_REPLY_ARCHIVED_ONLY'));
    assert.ok(lateReplyPost);
    assert.equal(lateReplyPost.payload.text, undefined);
    assert.equal(lateReplyPost.payload.body, undefined);
    const lateArt = h.store.readArtifact({ runId: lateReplyPost.sourceRunId, kind: 'report' });
    assert.ok(lateArt.content.includes('LATE_REPLY_ARCHIVED_ONLY'));

    // 6f. 父 Run 在轮内等待期间被 stop：不死锁 runQueues，且级联中断子 Run
    parentMode = 'stop_cascade';
    lateChildStarted = false;
    childStoppedByCascade = false;
    parentStopped = false;
    const rStop = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-inline-stop-1',
        template: 'salon',
        startMode: 'sequential',
        peerMode: 'inline',
        maxRuns: 4,
        brief: '父停止防死锁级联测试',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await waitFor(() => lateChildStarted, { label: 'stop_cascade child started' });
    const parentRun = h.store.getCase(rStop.receipt.caseId).runs.find((r) => r.memberId === 'm1');
    const stopRes = await h.engine.stopRun({ runId: parentRun.id, reason: 'user_stop' });
    await h.engine.waitForIdle({ timeoutMs: 5000 });

    assert.equal(childStoppedByCascade, true);
    assert.equal(parentStopped, true);
    assert.equal(stopRes.cascadedChildRunIds.length, 1);
    assert.deepEqual(stopRes.unresolvedRunIds, []);

    // 6g. 不可中断驱动拒绝轮内通道并提示回退回合末（携带合法临时 token 真实触发驱动能力拦截）
    const extHarness = makeHarness({
      workersState: inlineWorkersState,
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          capabilities: { stop: 'external', inlinePeer: true },
          onStart: async (_s, _c, { finish }) => finish({ status: 'completed', reportText: 'ok' }),
        }),
      ],
    });
    try {
      const extDispatcher = createCaseDispatcher({
        store: extHarness.store,
        driverRegistry: extHarness.driverRegistry,
        workersState: inlineWorkersState,
        instanceId: 'inst-1',
      });
      const extCoord = createPeerAskCoordinator({
        store: extHarness.store,
        dispatcher: extDispatcher,
        getInstanceId: () => 'inst-1',
        launchPeerRun: () => {},
        stopPeerRun: () => {},
      });
      const extCase = extHarness.store.startCase({
        input: {
          action: 'start',
          requestId: 'req-ext-stop-inline',
          template: 'single',
          peerMode: 'inline',
          brief: '不可中断驱动拒绝轮内',
          projectPath: projectDir,
          members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true }],
        },
        instanceId: 'inst-1',
      });
      const extToken = extCoord.issueToken(extCase.runs[0].id);
      const extAsk = await extCoord.handlePeerAsk({
        instanceId: 'inst-1',
        runId: extCase.runs[0].id,
        peerToken: extToken,
        to: 'm2',
        question: 'q',
      });
      assert.equal(extAsk.ok, false);
      assert.equal(extAsk.error.code, 'INLINE_PEER_UNSUPPORTED');

      // 6h. 父驱动探测异常不得被吞并误报为 driver_not_interruptible
      const errCoord = createPeerAskCoordinator({
        store: extHarness.store,
        dispatcher: {
          getWorkerPreset: (m) => extDispatcher.getWorkerPreset(m),
          checkDriverForMember: async () => {
            throw new Error('probe crashed');
          },
        },
        getInstanceId: () => 'inst-1',
        launchPeerRun: () => {},
        stopPeerRun: () => {},
      });
      const errToken = errCoord.issueToken(extCase.runs[0].id);
      const errAsk = await errCoord.handlePeerAsk({
        instanceId: 'inst-1',
        runId: extCase.runs[0].id,
        peerToken: errToken,
        to: 'm2',
        question: 'q',
      });
      assert.equal(errAsk.ok, false);
      assert.equal(errAsk.error.code, 'UNSUPPORTED');
      assert.equal(errAsk.error.reason, 'driver_unavailable');
    } finally {
      await extHarness.cleanup();
    }
  } finally {
    await httpServer.close();
    await h.cleanup();
    cleanupDir(projectDir);
  }
});

test('7. 崩溃 recover() 不重投已发任务、保留 writer_run_id，以及显式 release 解锁后恢复写能力', async () => {
  const projectDir = makeTempDir('ovsr-v4-recover-');
  const rootDir = makeTempDir('ovsr-v4-rec-db-');
  const dbPath = path.join(rootDir, 'overseer-v4.sqlite');
  let startCount = 0;

  const store1 = openCaseStore({ dbPath, instanceId: 'inst-old' });
  const c1 = store1.startCase({
    input: {
      action: 'start',
      requestId: 'req-crash-1',
      template: 'single',
      brief: '模拟崩溃遗留在途写运行',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
    instanceId: 'inst-old',
  });
  const orphanRunId = c1.runs[0].id;
  store1.applyRunEvent({ runId: orphanRunId, instanceId: 'inst-old', event: { type: 'started' } });
  store1.applyRunEvent({
    runId: orphanRunId,
    instanceId: 'inst-old',
    event: { type: 'bound', sessionKey: 'sess-orphan', memoryKey: 'mem-orphan' },
  });
  store1.close();

  const store2 = openCaseStore({ dbPath, instanceId: 'inst-new' });
  const engine2 = createCaseEngine({
    store: store2,
    driverRegistry: createDriverRegistry({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (_s, _c, { finish }) => {
            startCount += 1;
            finish({ status: 'completed', reportText: '新任务写入成功' });
          },
        }),
      ],
    }),
    instanceId: 'inst-new',
  });

  try {
    // 崩溃恢复：不重投已发任务，保留 writer_run_id 与 session_key / memory_key
    const rec = engine2.recover({ instanceId: 'inst-new' });
    assert.equal(rec.recoveredRunCount, 1);
    assert.deepEqual(rec.recoveredRunIds, [orphanRunId]);
    assert.equal(startCount, 0);

    const orphanView = store2.getRun(orphanRunId);
    assert.equal(orphanView.status, 'unknown');
    assert.equal(orphanView.reason, 'handle_lost');
    assert.equal(orphanView.releasedAt, null);

    // 遗留写占位仍阻断新写委托（诚实返回 BUSY）
    await assert.rejects(
      () => engine2.startCase({
        input: {
          action: 'start',
          requestId: 'req-blocked-by-orphan',
          template: 'single',
          brief: '应被遗留写占位阻断',
          projectPath: projectDir,
          members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
        },
      }),
      (err) => err?.code === ERROR_CODES.BUSY,
    );

    // 显式 release 解锁并关闭旧委托后恢复写能力
    const caseBefore = store2.getCase(c1.receipt.caseId);
    const relRes = await engine2.controlCase({
      input: {
        action: 'release',
        requestId: 'req-release-orphan',
        caseId: c1.receipt.caseId,
        expectedRevision: caseBefore.revision,
        runId: orphanRunId,
        confirmedStopped: true,
        note: '已人工确认旧进程退出',
      },
    });
    assert.equal(relRes.receipt.releasedWorkspaceWrite, true);
    await engine2.controlCase({
      input: {
        action: 'close',
        requestId: 'req-close-orphan',
        caseId: c1.receipt.caseId,
        expectedRevision: relRes.receipt.revision,
      },
    });

    const newWrite = await engine2.startCase({
      input: {
        action: 'start',
        requestId: 'req-after-release',
        template: 'single',
        brief: '解锁后恢复写入',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
      },
    });
    await engine2.waitForIdle();
    assert.equal(startCount, 1);
    assert.equal(store2.getCase(newWrite.receipt.caseId).state, 'closed');
  } finally {
    await engine2.disposeAll({ timeoutMs: 2000 });
    store2.close();
    cleanupDir(rootDir);
    cleanupDir(projectDir);
  }
});

test('8. Fix Pass 1 回归（P0-2/P0-3/P1-1/P1-2）：驱动返回 unknown 保留写锁转 waiting、consult+reuse+rework、reportPath全文与非盲consult动作、盲审隔离', async () => {
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-fp1-wt-');
  let e2ConsultDone = false;
  const h = makeHarness({
    workersState: buildEffectiveWorkerRegistry(
      parseWorkersConfig({
        schemaVersion: 2,
        revision: 1,
        presets: [
          { id: 'custom-hermes-proj', adapter: 'hermes-acp', memoryScope: 'project', inlinePeer: false },
        ],
      }),
      { source: 'file' },
    ),
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.rawPrompt.includes('UNKNOWN_STOP_CASE')) {
            const rDir = path.join(h.runsDir, spec.runId);
            fs.mkdirSync(rDir, { recursive: true });
            const rPath = path.join(rDir, 'report.md');
            fs.writeFileSync(rPath, '报告内容\n', 'utf8');
            await ctx.beforeSend({ sessionId: `sess-unv-${spec.runId}` });
            finish({
              status: 'unknown',
              reason: 'process_still_alive',
              reportText: '进程未停稳',
              result: {
                reportPath: rPath,
              },
            });
            return;
          }
          if (spec.rawPrompt.includes('REPORT_FILE_ACTION_CASE')) {
            const rDir = path.join(h.runsDir, spec.runId);
            fs.mkdirSync(rDir, { recursive: true });
            const rPath = path.join(rDir, 'report.md');
            const filler = '背景分析。'.repeat(200);
            fs.writeFileSync(
              rPath,
              `${filler}\n\n\`\`\`ovsr-action\n{"action":"ask_human","question":"需要人工确认"}\n\`\`\`\n`,
              'utf8',
            );
            finish({
              status: 'completed',
              result: {
                preview: '截断预览（不含尾部动作）',
                reportPath: rPath,
              },
            });
            return;
          }
          if (spec.rawPrompt.includes('BLIND_ISO_CASE')) {
            if (spec.memberId === 'author') {
              finish({ status: 'completed', reportText: 'V1' });
              return;
            }
            // 验证盲审者未继承 Case 级 threadId
            assert.equal(spec.input?.threadId, undefined);
            finish({ status: 'completed', reportText: '通过，无需修改。' });
            return;
          }
          if (spec.rawPrompt.includes('NONBLIND_CONSULT_ASK')) {
            if (spec.memberId === 'e1' && !spec.input?.askPostId && spec.input?.phase !== 'ask_return') {
              await waitFor(() => e2ConsultDone, { timeoutMs: 2000, label: 'e2 finished before e1 asks' });
              finish({
                status: 'completed',
                reportText: '求助 e2。\n\n```ovsr-action\n{"action":"ask_peer","to":["e2"],"question":"核实结论"}\n```',
              });
              return;
            }
            if (spec.memberId === 'e2') {
              finish({ status: 'completed', reportText: 'E2_CONSULT_PEER_REPLY' });
              e2ConsultDone = true;
              return;
            }
            finish({ status: 'completed', reportText: 'e1 收到答复并完成' });
            return;
          }
          if (spec.rawPrompt.includes('CONSULT_REUSE_WRITABLE')) {
            const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
            if (spec.input?.phase === 'rework') {
              assert.ok(spec.workspaceAttach?.worktreePath, 'rework 必须重挂原树并传 workspaceAttach');
              assert.notEqual(wtPath.toLowerCase(), repoDir.toLowerCase());
              fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 9;\n', 'utf8');
              await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
              finish({ status: 'completed', reportText: 'consult reuse rework 完成' });
              return;
            }
            finish({ status: 'completed', reportText: `consult opinion ${spec.memberId}` });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
      createMockDriver({
        id: 'hermes-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.rawPrompt.includes('BLIND_ISO_CASE')) {
            assert.equal(spec.memoryScope, 'run', '独立盲审必须强制 run 记忆域');
            assert.equal(spec.input?.memoryScope, 'run');
            assert.equal(spec.executionProfile?.memoryScope, 'run');
            assert.equal(spec.input?.threadId, undefined);
            finish({ status: 'completed', reportText: '通过，无需修改。' });
            return;
          }
          finish({ status: 'completed', reportText: 'hermes ok' });
        },
      }),
    ],
  });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: h.runsDir });
  const engine = createCaseEngine({
    store: h.store,
    driverRegistry: h.driverRegistry,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals: h.signals,
    runsDir: h.runsDir,
    dataDir: h.rootDir,
    instanceId: 'inst-1',
    workersState: buildEffectiveWorkerRegistry(
      parseWorkersConfig({
        schemaVersion: 2,
        revision: 1,
        presets: [
          { id: 'custom-hermes-proj', adapter: 'hermes-acp', memoryScope: 'project', inlinePeer: false },
        ],
      }),
      { source: 'file' },
    ),
  });

  try {
    // P0-2: 驱动返回 honest unknown 时引擎转 waiting、保留写锁与 reportPath、不自动关闭 single
    const unvRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p02-unknown',
        template: 'single',
        brief: 'UNKNOWN_STOP_CASE',
        projectPath: repoDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
      },
    });
    await engine.waitForIdle();
    const unvCase = h.store.getCase(unvRes.receipt.caseId);
    assert.equal(unvCase.state, 'waiting');
    assert.equal(unvCase.runs[0].status, 'unknown');
    assert.equal(unvCase.runs[0].releasedAt, null);
    assert.ok(unvCase.runs[0].result.reportPath);
    assert.equal(unvCase.workspaces[0].writerRunId, unvCase.runs[0].id);

    // 显式释放并关闭，方便后续用例
    const rel = await engine.controlCase({
      input: {
        action: 'release',
        requestId: 'req-p02-rel',
        caseId: unvCase.id,
        expectedRevision: unvCase.revision,
        runId: unvCase.runs[0].id,
        confirmedStopped: true,
      },
    });
    await engine.controlCase({
      input: { action: 'close', requestId: 'req-p02-close', caseId: unvCase.id, expectedRevision: rel.receipt.revision },
    });

    // P1-1a: 无内联 reportText 时从 reportPath 有界读取全文进 parseOvsrAction（不以截断 preview 代替）
    const rfRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p11-reportfile',
        template: 'single',
        brief: 'REPORT_FILE_ACTION_CASE',
        projectPath: repoDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await engine.waitForIdle();
    const rfCase = h.store.getCase(rfRes.receipt.caseId);
    assert.equal(rfCase.state, 'waiting');
    assert.equal(rfCase.reason, 'ask_human');

    // P1-1b: 非盲审 consult 的合法回合末 ask_peer 先于汇合分支执行
    const nbcRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p11-consult-ask',
        template: 'consult',
        independentReview: false,
        maxRuns: 4,
        brief: 'NONBLIND_CONSULT_ASK',
        projectPath: repoDir,
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await engine.waitForIdle();
    const nbcCase = h.store.getCase(nbcRes.receipt.caseId);
    assert.equal(nbcCase.state, 'waiting');
    assert.equal(nbcCase.reason, 'consult_completed');
    assert.ok(nbcCase.posts.some((p) => p.kind === 'ask' && p.fromMember === 'e1'));

    // P1-2: 独立盲审绝不透传 Case 级 threadId 且强制 memoryScope='run'
    const biRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p12-blind-iso',
        template: 'review_loop',
        threadId: 'thr-case-shared',
        brief: 'BLIND_ISO_CASE',
        projectPath: repoDir,
        maxRuns: 4,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'custom-hermes-proj', memoryScope: 'project' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await engine.waitForIdle();
    const biCase = h.store.getCase(biRes.receipt.caseId);
    assert.equal(biCase.state, 'waiting');
    assert.equal(biCase.reason, 'review_completed');

    // P0-3a: consult + reuse + rework 无写职责成员 -> 诚实转 waiting('writable_author_missing')，不强覆盖只读顾问
    const prepRo = await worktreeManager.prepareWorktree({ projectRoot: repoDir, cwd: repoDir, runId: 'ro-reuse-wt' });
    const roWs = h.store.bindWorkspace({
      checkoutRoot: prepRo.worktreePath,
      repoKey: prepRo.repoKey,
      kind: 'worktree',
      baseCommit: prepRo.baseline.commitRef,
      lifecycle: { ...prepRo.worktreeLifecycle, cwdRel: prepRo.cwdRel || '' },
      gitState: 'git',
    });
    const cRoRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p03-ro-rework',
        template: 'consult',
        brief: '只读顾问拒绝强改写者',
        projectPath: repoDir,
        workspace: { mode: 'reuse', workspaceId: roWs.id },
        members: [{ id: 'a1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await engine.waitForIdle();
    const cRoWait = h.store.getCase(cRoRes.receipt.caseId);
    const cRoAfter = await engine.controlCase({
      input: {
        action: 'resume',
        requestId: 'req-p03-ro-resume',
        caseId: cRoWait.id,
        expectedRevision: cRoWait.revision,
        next: 'rework',
      },
    });
    await engine.waitForIdle();
    assert.equal(cRoAfter.case.state, 'waiting');
    assert.equal(cRoAfter.case.reason, 'writable_author_missing');
    assert.equal(cRoAfter.case.runs.filter((r) => r.input?.phase === 'rework').length, 0);

    // P0-3b: consult + reuse + rework 有写职责成员 -> 重挂原树带 workspaceAttach，完成后收尾 waiting('rework_completed')
    const prepWr = await worktreeManager.prepareWorktree({ projectRoot: repoDir, cwd: repoDir, runId: 'wr-reuse-wt' });
    const wrWs = h.store.bindWorkspace({
      checkoutRoot: prepWr.worktreePath,
      repoKey: prepWr.repoKey,
      kind: 'worktree',
      baseCommit: prepWr.baseline.commitRef,
      lifecycle: { ...prepWr.worktreeLifecycle, cwdRel: prepWr.cwdRel || '' },
      gitState: 'git',
    });
    const cWrRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p03-wr-rework',
        template: 'consult',
        brief: 'CONSULT_REUSE_WRITABLE',
        projectPath: repoDir,
        workspace: { mode: 'reuse', workspaceId: wrWs.id, scope: ['src'] },
        members: [
          { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'dev', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        ],
      },
    });
    await engine.waitForIdle();
    const cWrWait = h.store.getCase(cWrRes.receipt.caseId);
    await engine.controlCase({
      input: {
        action: 'resume',
        requestId: 'req-p03-wr-resume',
        caseId: cWrWait.id,
        expectedRevision: cWrWait.revision,
        next: 'rework',
      },
    });
    await engine.waitForIdle();
    const cWrDone = h.store.getCase(cWrWait.id);
    assert.equal(cWrDone.state, 'waiting');
    assert.equal(cWrDone.reason, 'rework_completed');
    assert.ok(cWrDone.posts.some((p) => p.kind === 'delivery'));
    assert.equal(cWrDone.runs.find((r) => r.input?.phase === 'rework').memberId, 'dev');
  } finally {
    await engine.disposeAll({ timeoutMs: 2000 });
    await h.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(repoDir);
  }
});

test('9. Fix Pass 1 回归（P1-5/P1-6/P1-7/P1-8）：worktree稳定runId、二次返工、保护旧盲审Q、建树跨pause/resume/close校验段', async () => {
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-fp1-wt2-');
  let failNextPrepare = false;
  let blockPrepareGate = null;
  let prepareStartedNotify = null;
  let reworkCount = 0;

  const h = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.input?.phase === 'rework') {
            reworkCount += 1;
            finish({ status: 'completed', reportText: `返工第 ${reworkCount} 次` });
            return;
          }
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          if (spec.rawPrompt.includes('PROTECT_Q_CASE')) {
            if (spec.memberId === 'r1') {
              finish({ status: 'completed', reportText: 'r1 done' });
              return;
            }
            // r2 保持挂起直到测试手动 pause
            await new Promise((r) => setTimeout(r, 150));
            finish({ status: 'completed', reportText: 'r2 late done' });
            return;
          }
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (wtPath && spec.access === 'write') {
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 3;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
          }
          finish({ status: 'completed', reportText: 'wt single ok' });
        },
      }),
    ],
  });
  const realWt = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: h.runsDir });
  const wrappedWt = {
    ...realWt,
    async prepareWorktree(args) {
      if (failNextPrepare) {
        failNextPrepare = false;
        throw new Error('simulated_git_worktree_add_failed');
      }
      const prep = await realWt.prepareWorktree(args);
      if (blockPrepareGate) {
        prepareStartedNotify?.(prep.worktreePath);
        await blockPrepareGate;
      }
      return prep;
    },
  };
  const engine = createCaseEngine({
    store: h.store,
    driverRegistry: h.driverRegistry,
    worktreeManager: wrappedWt,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals: h.signals,
    runsDir: h.runsDir,
    dataDir: h.rootDir,
    instanceId: 'inst-1',
  });

  try {
    // P1-5a: dispatch(isolation='worktree') 首次回执、query(request)、重放 100% 含同一稳定 runId
    const wtOk = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p15-wt-ok',
        projectPath: repoDir,
        purpose: 'implement',
        isolation: 'worktree',
        prompt: 'worktree 稳定 runId 验证',
      },
    });
    assert.equal(typeof wtOk.receipt.runId, 'string');
    const storedReq = h.store.getRequest('req-p15-wt-ok');
    assert.equal(storedReq.receipt.runId, wtOk.receipt.runId);
    const replayed = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p15-wt-ok',
        projectPath: repoDir,
        purpose: 'implement',
        isolation: 'worktree',
        prompt: 'worktree 稳定 runId 验证',
      },
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.receipt.runId, wtOk.receipt.runId);
    await engine.waitForIdle();
    const okRun = h.store.getRun(wtOk.receipt.runId);
    assert.equal(okRun.status, 'completed');
    assert.ok(okRun.workspaceId);

    // P1-5b: 事务外建树失败时该预分配 Run 诚实落 failed 且可查
    failNextPrepare = true;
    const wtFail = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p15-wt-fail',
        projectPath: repoDir,
        purpose: 'implement',
        isolation: 'worktree',
        prompt: '建树失败落 failed',
      },
    });
    assert.equal(typeof wtFail.receipt.runId, 'string');
    assert.equal(h.store.getRequest('req-p15-wt-fail').receipt.runId, wtFail.receipt.runId);
    await engine.waitForIdle();
    const failedRun = h.store.getRun(wtFail.receipt.runId);
    assert.equal(failedRun.status, 'failed');
    assert.equal(h.store.getCase(wtFail.receipt.caseId).remainingRuns, 1);

    // P1-6: 对同一齐卷 broadcast 连续发起两次 manual resume(next='rework') 不撞唯一键
    const rl2 = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p16-rework-twice',
        template: 'review_loop',
        brief: '二次返工验证',
        projectPath: repoDir,
        maxRuns: 6,
        maxReworks: 0,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await engine.waitForIdle();
    let cRl = h.store.getCase(rl2.receipt.caseId);
    await engine.controlCase({
      input: { action: 'resume', requestId: 'req-p16-rw-1', caseId: cRl.id, expectedRevision: cRl.revision, next: 'rework' },
    });
    await engine.waitForIdle();
    cRl = h.store.getCase(cRl.id);
    await engine.controlCase({
      input: { action: 'resume', requestId: 'req-p16-rw-2', caseId: cRl.id, expectedRevision: cRl.revision, next: 'rework' },
    });
    await engine.waitForIdle();
    cRl = h.store.getCase(cRl.id);
    assert.equal(reworkCount, 2);
    assert.equal(cRl.state, 'waiting');
    assert.equal(cRl.reason, 'rework_completed');

    // P1-6b: start 后续 Run 预留失败（direct 写冲突 BUSY）时 Case 在当前段收口 waiting，绝不留空跑 running
    const busyStartErr = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p16-busy-reserve',
        template: 'review_loop',
        brief: '预留冲突收口 waiting',
        projectPath: repoDir,
        maxRuns: 4,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    }).then(() => null, (err) => err);
    assert.equal(busyStartErr?.code, ERROR_CODES.BUSY);
    const busyStartCase = h.store.listCases({}).cases.find((c) => c.title === '预留冲突收口 waiting');
    assert.equal(busyStartCase.state, 'waiting', '预留失败不得留下空跑 running Case');

    // 关闭 cRl 释放 repoDir owner_case_id，供 P1-7 使用
    await engine.controlCase({
      input: { action: 'close', requestId: 'req-p16-close', caseId: cRl.id, expectedRevision: cRl.revision },
    });

    // P1-7: 未齐卷旧盲审 current_q 在 resume(next='continue') 时被保护（不覆盖丢弃）
    const pq = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p17-protect-q',
        template: 'review_loop',
        brief: 'PROTECT_Q_CASE',
        projectPath: repoDir,
        maxRuns: 5,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await waitFor(() => {
      const c = h.store.getCase(pq.receipt.caseId, { viewer: 'internal_gather' });
      return c.currentQ !== null && c.runs.some((r) => r.memberId === 'r1' && r.status === 'completed');
    }, { label: 'blind q created and r1 finished' });
    const pqMid = h.store.getCase(pq.receipt.caseId, { viewer: 'internal_gather' });
    const origQ = pqMid.currentQ;
    await engine.controlCase({
      input: { action: 'pause', requestId: 'req-p17-pause', caseId: pqMid.id, expectedRevision: pqMid.revision },
    });
    const pqPaused = h.store.getCase(pqMid.id, { viewer: 'internal_gather' });
    // 人为确保仅 r1 交卷（移除 r2？直接先用 pause+resume 在 r2 完成前！）
    const pqResumed = await engine.controlCase({
      input: { action: 'resume', requestId: 'req-p17-cont', caseId: pqMid.id, expectedRevision: pqPaused.revision, next: 'continue' },
    });
    assert.equal(pqResumed.case.state, 'waiting');
    assert.equal(pqResumed.case.reason, 'blind_review_pending');
    assert.equal(pqResumed.case.currentQ, origQ, '原未公开盲审 Q 绝不能被 continue 覆盖');
    await engine.waitForIdle();

    // P1-8: 异步建树跨越 pause -> resume(segment=2) 时绝不绑定到新段且保留磁盘工作树
    let createdWtPath = null;
    let releasePrep = null;
    blockPrepareGate = new Promise((r) => { releasePrep = r; });
    const prepReady = new Promise((r) => { prepareStartedNotify = r; });
    const wtRace = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p18-wt-seg',
        projectPath: repoDir,
        purpose: 'implement',
        isolation: 'worktree',
        prompt: '建树跨切段验证',
      },
    });
    createdWtPath = await prepReady;
    const midRace = h.store.getCase(wtRace.receipt.caseId);
    const p1 = await engine.controlCase({
      input: { action: 'pause', requestId: 'req-p18-pause', caseId: midRace.id, expectedRevision: midRace.revision },
    });
    // 关闭 Case 验证不给已关闭 Case 挂 owner_case_id
    await engine.controlCase({
      input: { action: 'close', requestId: 'req-p18-close', caseId: midRace.id, expectedRevision: p1.receipt.revision },
    });
    releasePrep();
    await engine.waitForIdle();
    blockPrepareGate = null;
    const closedRace = h.store.getCase(midRace.id);
    assert.equal(closedRace.workspaces.length, 0, '绝不能给已关闭 Case 挂 owner_case_id');
    assert.equal(fs.existsSync(createdWtPath), true, '磁盘工作树目录必须保留');
    const cancelledRaceRun = h.store.getRun(wtRace.receipt.runId);
    assert.equal(cancelledRaceRun.status, 'cancelled');
    assert.equal(cancelledRaceRun.reason, 'cancelled_before_send');
    assert.equal(cancelledRaceRun.workspaceId, null);
  } finally {
    await engine.disposeAll({ timeoutMs: 2000 });
    await h.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(repoDir);
  }
});

test('10. Fix Pass 1 回归（P1-9/P1-11/P1-13/P2-1）：stop同步冻结与unresolvedRunIds、预检退款与暂停ask返航、sourceMode=changes、salon顺序原文、预设禁回退与inlinePeer三方门禁', async () => {
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-fp1-wt3-');
  const seqPrompts = [];
  let childStarted = false;
  let releaseChildStop = null;
  const childStopGate = new Promise((r) => { releaseChildStop = r; });
  let parentPeerToken = null;
  let parentRunId = null;
  let askPauseDone = false;

  const workersV2 = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      slots: { worker: { inlinePeer: true } },
      presets: [{ id: 'custom-no-inline', adapter: 'agy-acp', inlinePeer: false }],
    }),
    { source: 'file' },
  );

  const h = makeHarness({
    workersState: workersV2,
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        capabilities: { stop: 'process', inlinePeer: true },
        onStart: async (spec, ctx, { finish, setStop }) => {
          if (spec.rawPrompt.includes('SALON_SEQ_原文')) {
            seqPrompts.push({ memberId: spec.memberId, prompt: spec.rawPrompt, embedded: spec.caseContextEmbeddedInRawPrompt });
            if (spec.memberId === 's1') {
              finish({ status: 'completed', reportText: 'FIRST_SEAT_UNIQUE_POINT_ALPHA' });
              return;
            }
            finish({ status: 'completed', reportText: '收敛。\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          if (spec.rawPrompt.includes('STOP_FREEZE_CASE') || spec.rawPrompt.includes('子问询挂起')) {
            if (spec.memberId === 'm1' && !spec.input?.inline) {
              parentRunId = spec.runId;
              const args = spec.mcpServers?.[0]?.args || [];
              parentPeerToken = readCliFlagValue(args, '--peer-token');
              await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
              // stop 返回但未 settle done，验证 unresolvedRunIds 诚实披露
              setStop(() => {});
              return;
            }
            if (spec.memberId === 'm2') {
              childStarted = true;
              setStop(async () => {
                await childStopGate;
                finish({ status: 'cancelled', reason: 'parent_stopped' });
              });
              return;
            }
          }
          if (spec.rawPrompt.includes('PAUSED_ASK_HOLD') || spec.rawPrompt.includes('暂停期间回答')) {
            if (spec.memberId === 'm1' && !spec.input?.askPostId && spec.input?.phase !== 'ask_return') {
              finish({
                status: 'completed',
                reportText: '问 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"暂停期间回答"}\n```',
              });
              return;
            }
            if (spec.memberId === 'm2') {
              await waitFor(() => askPauseDone, { timeoutMs: 2000, label: 'case paused while m2 runs' });
              finish({ status: 'completed', reportText: 'M2_PAUSED_ANSWER' });
              return;
            }
            finish({ status: 'completed', reportText: 'm1 恢复返航完成\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          if (spec.rawPrompt.includes('SOURCE_RUN_PRODUCER')) {
            const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 42;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'PRIVATE_PRODUCER_REPORT_SHOULD_HIDE' });
            return;
          }
          if (spec.rawPrompt.includes('SOURCE_RUN_CONSUMER')) {
            // 验证 sourceRun 与 sourceMode='changes' 已被贯通至 spec 且 resolveUnifiedContext 不被 caseContext 吞掉
            assert.equal(spec.input?.sourceMode, 'changes');
            assert.ok(spec.sourceRun);
            const resolved = await resolveUnifiedContext(spec, { adapter: 'agy-acp' });
            assert.equal(resolved.ok, true);
            assert.equal(resolved.mode, 'changes');
            const joined = resolved.sections.join('\n');
            assert.ok(joined.includes('export const v = 42;'));
            assert.equal(joined.includes('PRIVATE_PRODUCER_REPORT_SHOULD_HIDE'), false);
            finish({ status: 'completed', reportText: 'changes 盲审消费完成' });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
      createMockDriver({
        id: 'codex-gpt',
        capabilities: { stop: 'external', inlinePeer: false },
        onStart: async () => {
          // 保持挂起，用于验证 stopCase 对 external 驱动归入 unresolvedRunIds
        },
      }),
    ],
  });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: h.runsDir });
  const engine = createCaseEngine({
    store: h.store,
    driverRegistry: h.driverRegistry,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    signals: h.signals,
    runsDir: h.runsDir,
    dataDir: h.rootDir,
    instanceId: 'inst-1',
    workersState: workersV2,
    peerServerConfig: { port: 49999, instanceId: 'inst-1' },
  });

  try {
    // P1-13a: salon sequential 注入上一席 reply 原文且只组装一次
    const seqRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p113-seq',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: 'SALON_SEQ_原文',
        projectPath: repoDir,
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await engine.waitForIdle();
    assert.ok(seqRes.receipt.caseId);
    assert.equal(seqPrompts.length, 2);
    assert.equal(seqPrompts[1].memberId, 's2');
    assert.ok(seqPrompts[1].prompt.includes('FIRST_SEAT_UNIQUE_POINT_ALPHA'));
    assert.equal(seqPrompts[1].embedded, true);

    // P1-13b: dispatch(sourceRunId, sourceMode='changes') 贯通至 resolveUnifiedContext
    const prod = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p113-prod',
        projectPath: repoDir,
        purpose: 'implement',
        isolation: 'worktree',
        prompt: 'SOURCE_RUN_PRODUCER',
      },
    });
    await engine.waitForIdle();
    const cons = await engine.startCase({
      kind: 'dispatch',
      input: {
        requestId: 'req-p113-cons',
        projectPath: repoDir,
        purpose: 'review',
        profile: 'worker',
        sourceRunId: prod.receipt.runId,
        sourceMode: 'changes',
        prompt: 'SOURCE_RUN_CONSUMER',
      },
    });
    await engine.waitForIdle();
    assert.equal(h.store.getRun(cons.receipt.runId).status, 'completed');

    // P1-11: 暂停期间答齐的 ask_peer return_holds_json 在 resume(continue) 时消费触发返航
    const holdRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p111-hold',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 3,
        brief: 'PAUSED_ASK_HOLD',
        projectPath: repoDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await waitFor(() => {
      const c = h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
      return Object.keys(c.returnHolds).length > 0;
    }, { label: 'ask return hold created' });
    const hMid = h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
    const pHold = await engine.controlCase({
      input: { action: 'pause', requestId: 'req-p111-pause', caseId: hMid.id, expectedRevision: hMid.revision },
    });
    askPauseDone = true;
    await waitFor(() => {
      const c = h.store.getCase(hMid.id, { viewer: 'internal_gather' });
      return c.runs.some((r) => r.memberId === 'm2' && r.status === 'completed');
    }, { label: 'm2 answered while paused' });
    // resume(continue) 应消费 return_holds 触发 m1 ask_return（不会永久冻结额度）
    await engine.controlCase({
      input: { action: 'resume', requestId: 'req-p111-res', caseId: hMid.id, expectedRevision: pHold.receipt.revision, next: 'continue' },
    });
    await engine.waitForIdle();
    const hAfter = h.store.getCase(hMid.id, { viewer: 'internal_gather' });
    assert.deepEqual(hAfter.returnHolds, {});
    assert.equal(hAfter.runs.some((r) => r.input?.phase === 'ask_return'), true);

    // P1-9a: stopRun(parent) 同步冻结阻断新问询，且未收尾停稳 Run 诚实归入 unresolvedRunIds
    const sfRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p19-freeze',
        template: 'salon',
        startMode: 'sequential',
        peerMode: 'inline',
        maxRuns: 4,
        brief: 'STOP_FREEZE_CASE',
        projectPath: repoDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await waitFor(() => parentRunId && parentPeerToken, { label: 'parent ready' });
    void engine.handlePeerAsk({
      instanceId: 'inst-1',
      runId: parentRunId,
      peerToken: parentPeerToken,
      to: 'm2',
      question: '子问询挂起',
      timeoutMs: 10_000,
    });
    await waitFor(() => childStarted, { label: 'child started' });
    const stopParentPromise = engine.stopRun({ runId: parentRunId, reason: 'user_stop' });
    // 紧接着同步发起的新 ask_peer 必须被 PARENT_STOPPED 立即拦截
    const blockedAsk = await engine.handlePeerAsk({
      instanceId: 'inst-1',
      runId: parentRunId,
      peerToken: parentPeerToken,
      to: 'm2',
      question: '停止中偷插新问询',
      timeoutMs: 5_000,
    });
    assert.equal(blockedAsk.ok, false);
    assert.equal(blockedAsk.error.code, 'PARENT_STOPPED');
    releaseChildStop?.();
    const stopParentOut = await stopParentPromise;
    assert.ok(stopParentOut.unresolvedRunIds.includes(parentRunId), '未停稳的父 Run 必须归入 unresolvedRunIds');

    // P1-9b: stopCase 对 external（不可中断）驱动诚实归入 unresolvedRunIds，绝不虚报已停
    const extRes = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p19-ext',
        template: 'single',
        brief: '不可中断外部驱动',
        projectPath: repoDir,
        members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    });
    await delay(30);
    const extStop = await engine.stopCase({ caseId: extRes.receipt.caseId, reason: 'stop_ext' });
    assert.deepEqual(extStop.stoppedRunIds, []);
    assert.deepEqual(extStop.unresolvedRunIds, [extRes.receipt.runId]);

    // P2-1a: 缺失/已热移除的 custom-* 预设直接报 INVALID_INPUT，绝不静默回退
    await assert.rejects(
      () => engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-p21-missing-preset',
          template: 'single',
          brief: '缺失自定义预设',
          projectPath: repoDir,
          members: [{ id: 'm1', profile: 'custom-removed', purpose: 'research', access: 'read' }],
        },
      }),
      (err) => err?.code === ERROR_CODES.INVALID_INPUT,
    );

    // P2-1b: 成员级 inlinePeer: true 不能绕过预设 inlinePeer: false 开关
    const disp = createCaseDispatcher({
      store: h.store,
      driverRegistry: h.driverRegistry,
      workersState: workersV2,
      peerServerConfig: { port: 49999, instanceId: 'inst-1' },
      instanceId: 'inst-1',
    });
    const noInlineRes = h.store.startCase({
      input: {
        action: 'start',
        requestId: 'req-p21-no-bypass',
        template: 'single',
        peerMode: 'inline',
        brief: '禁止成员绕过预设',
        projectPath: repoDir,
        members: [{ id: 'm1', profile: 'custom-no-inline', inlinePeer: true, purpose: 'research', access: 'read' }],
      },
      instanceId: 'inst-1',
    });
    const builtSpec = disp.prepareRunSpec({
      caseRecord: noInlineRes.case,
      run: noInlineRes.runs[0],
      member: noInlineRes.case.members[0],
      triggerPost: noInlineRes.case.posts[0],
      driverEffectiveCaps: { stop: 'process', inlinePeer: true },
      peerToken: 'tok-test',
    });
    assert.equal(builtSpec.mcpServers.length, 0, '预设 inlinePeer=false 时严禁注入 ovsr-peer');

    // P1-11: driver.start() 抛异常落 unknown 且不退回预算；launch 阶段探测翻为不可用时确认未调用 driver.start() 并真实退款
    const preflightH = makeHarness({
      workersState: workersV2,
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          available: true,
          onStart: async () => {
            throw new Error('ambiguous_start_crash');
          },
        }),
      ],
    });
    try {
      const fakeMissingReg = createDriverRegistry({
        drivers: [
          {
            ...createMockDriver({ id: 'agy-acp', onStart: async () => {} }),
            start() {
              throw new Error('ambiguous_start_crash');
            },
          },
        ],
      });
      const startCrashEngine = createCaseEngine({
        store: preflightH.store,
        driverRegistry: fakeMissingReg,
        instanceId: 'inst-1',
        workersState: workersV2,
      });
      // driver.start() 抛错 -> unknown 且不退款（maxRuns=1 -> remaining=0）
      const crashRes = await startCrashEngine.startCase({
        input: {
          action: 'start',
          requestId: 'req-p111-start-crash',
          template: 'single',
          maxRuns: 1,
          brief: 'start 抛错不退款',
          projectPath: repoDir,
          members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
      });
      await startCrashEngine.waitForIdle();
      const crashCase = preflightH.store.getCase(crashRes.receipt.caseId);
      assert.equal(crashCase.runs[0].status, 'unknown');
      assert.equal(crashCase.remainingRuns, 0, '无法确认是否已启动的 unknown 不得退款');
      // 模拟驱动探测在 launch 阶段变为不可用 -> 确认未调用 driver.start() 退回预算（TOCTOU 竞态）
      let probeAvail = true;
      const flipReg = createDriverRegistry({
        drivers: [
          {
            ...createMockDriver({ id: 'agy-acp', onStart: async () => {} }),
            async probe() {
              const cur = probeAvail;
              probeAvail = false;
              return { id: 'agy-acp', available: cur, reason: cur ? null : 'exe_disappeared', warnings: [] };
            },
          },
        ],
      });
      const flipEngine = createCaseEngine({
        store: preflightH.store,
        driverRegistry: flipReg,
        instanceId: 'inst-1',
        workersState: workersV2,
      });
      const flipRes = await flipEngine.startCase({
        input: {
          action: 'start',
          requestId: 'req-p111-flip-refund',
          template: 'single',
          maxRuns: 1,
          brief: 'launch 预检失败退款',
          projectPath: repoDir,
          members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
      });
      await flipEngine.waitForIdle();
      const flipCase = preflightH.store.getCase(flipRes.receipt.caseId);
      assert.equal(flipCase.runs[0].status, 'blocked');
      assert.equal(flipCase.remainingRuns, 1, '确认未调用 driver.start() 的预检失败必须退回预算');
      await startCrashEngine.disposeAll({ timeoutMs: 1000 });
      await flipEngine.disposeAll({ timeoutMs: 1000 });
    } finally {
      await preflightH.cleanup();
    }
  } finally {
    await engine.disposeAll({ timeoutMs: 2000 });
    await h.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(repoDir);
  }
});

test('11. Fix Pass 3 回归（R1/R2/R3/R4）：双 45KiB 报告齐卷远低于 512KiB、盲审不漏 threadId/sessionKey、single 发送前 stop 关闭 Case、热移除 custom-* 转 waiting', async () => {
  const repoDir = createTempGitRepo();
  const projectDir = makeTempDir('ovsr-v4-fp3-r-');

  // --- R1: 两份 45 KiB 报告齐卷 + 45 KiB 末尾"需要修改"仍触发返工 ---
  const body45k = (tag, suffix = '') => `${tag}_${'甲'.repeat(15000)}${suffix}`; // ~45 KiB UTF-8
  const hR1 = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'consult') {
            finish({ status: 'completed', reportText: body45k(`CONSULT_${spec.memberId}`) });
            return;
          }
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: body45k('IMPL_V1') });
            return;
          }
          if (spec.input?.phase === 'review') {
            finish({ status: 'completed', reportText: body45k(`REV_${spec.memberId}`, '\n结论：需要修改并发边界') });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  try {
    const cRes = await hR1.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-fp3-r1-45k',
        template: 'consult',
        brief: '双 45KiB 报告齐卷体积上限验证',
        projectPath: projectDir,
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await hR1.engine.waitForIdle();
    const detail = hR1.store.getCase(cRes.receipt.caseId);
    const detailBytes = Buffer.byteLength(JSON.stringify(detail), 'utf8');
    assert.ok(detailBytes < 64 * 1024, `双 45KiB 报告齐卷后 case_detail 应远低于 512 KiB，实际 ${detailBytes} B`);
    for (const r of detail.runs) {
      assert.equal(r.result.reportText, undefined);
      const art = hR1.store.readArtifact({ runId: r.id, kind: 'report', offset: 0, limit: 65536 });
      assert.ok(art.totalBytes > 40 * 1024, `完整 45KiB 原文应仍可经 artifact 读取，实际 ${art.totalBytes} B`);
    }
    const replies = detail.posts.filter((p) => p.kind === 'reply');
    assert.equal(replies.length, 2);
    for (const rp of replies) {
      assert.equal(rp.payload.text, undefined);
      assert.equal(rp.payload.body, undefined);
      assert.equal(rp.payload.rawReport, undefined);
      assert.equal(rp.payload.bodyText, undefined);
      assert.ok(rp.payload.reportPath);
      assert.ok(rp.payload.artifactDir);
    }
    const bc = detail.posts.find((p) => p.kind === 'broadcast');
    assert.equal(bc.payload.replyPostIds.length, 2);
    assert.equal(bc.payload.replies.length, 2);
    for (const snap of bc.payload.replies) {
      assert.equal(snap.payload.text, undefined);
      assert.equal(snap.payload.body, undefined);
      assert.equal(snap.payload.rawReport, undefined);
      assert.equal(snap.payload.bodyText, undefined);
      assert.ok(snap.payload.reportPath);
    }

    // review_loop：45 KiB 报告末尾才出现 "需要修改"，应从内存全文解析 verdict='changes_requested' 并触发 rework
    const rlRes = await hR1.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-fp3-r1-verdict',
        template: 'review_loop',
        maxRuns: 4,
        maxReworks: 1,
        brief: '末尾评审结论解析',
        projectPath: repoDir,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await hR1.engine.waitForIdle();
    const rlCase = hR1.store.getCase(rlRes.receipt.caseId);
    assert.ok(rlCase.runs.some((r) => r.input?.phase === 'rework'), '末尾需要修改必须触发 rework');
    const revReply = rlCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
    assert.equal(revReply.payload.verdict, 'changes_requested');
  } finally {
    await hR1.cleanup();
  }

  // --- R3: single 发送前 stopRun 关闭 Case 并发射段级 .done 信号 ---
  let probeCall = 0;
  let releaseProbe;
  let probeBlockedResolve;
  const probeBlocked = new Promise((r) => { probeBlockedResolve = r; });
  const r3Root = makeTempDir('ovsr-v4-fp3-r3-');
  const r3DbPath = path.join(r3Root, 'overseer-v4.sqlite');
  const r3RunsDir = path.join(r3Root, 'runs-v4');
  const r3SignalsDir = path.join(r3Root, 'signals');
  const r3Store = openCaseStore({ dbPath: r3DbPath, runsDir: r3RunsDir, instanceId: 'inst-r3' });
  const r3Signals = createRunSignalEmitter({ signalsDir: r3SignalsDir });
  const r3Driver = {
    id: 'agy-acp',
    capabilities: { adapter: 'agy-acp', role: 'acp', stop: 'process', inlinePeer: true, resumeSession: true, memoryIsolation: 'none', supportsImages: true, supportsWorktree: true },
    async probe() {
      probeCall += 1;
      // 第 1 次 probe 发生在 startCase 预检，第 2 次发生在 launchOneRun 驱动检查期间
      if (probeCall === 2) {
        probeBlockedResolve();
        await new Promise((r) => { releaseProbe = r; });
      }
      return { id: 'agy-acp', available: true, reason: null, warnings: [], capabilities: this.capabilities };
    },
    start() {
      throw new Error('SHOULD_NOT_START_AFTER_STOP_BEFORE_SEND');
    },
  };
  const r3Engine = createCaseEngine({
    store: r3Store,
    driverRegistry: createDriverRegistry({ drivers: [r3Driver] }),
    signals: r3Signals,
    runsDir: r3RunsDir,
    dataDir: r3Root,
    instanceId: 'inst-r3',
  });
  try {
    const sRes = await r3Engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-fp3-r3-single',
        template: 'single',
        maxRuns: 1,
        brief: 'single 发送前取消',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await probeBlocked;
    await r3Engine.stopRun({ runId: sRes.receipt.runId, reason: 'user_cancel' });
    releaseProbe();
    await r3Engine.waitForIdle();
    const closedSingle = r3Store.getCase(sRes.receipt.caseId);
    assert.equal(closedSingle.runs[0].status, 'cancelled');
    assert.equal(closedSingle.runs[0].reason, 'cancelled_before_send');
    assert.equal(closedSingle.remainingRuns, 1, '发送前取消应退回预算');
    assert.equal(closedSingle.state, 'closed', 'single 发送前 stopRun 必须关闭所属 Case');
    await r3Signals.flush(1000);
    assert.equal(
      await isValidSignalFile(path.join(r3SignalsDir, `${closedSingle.id}.s1.done`), `${closedSingle.id}.s1`, r3SignalsDir),
      true,
      '必须发射 Case 段级 .done 信号',
    );
  } finally {
    releaseProbe?.();
    await r3Engine.disposeAll({ timeoutMs: 2000 });
    await r3Signals.flush(1000);
    r3Store.close();
    cleanupDir(r3Root);
  }

  // --- R4: 热移除 custom-* 预设后 ask_peer / handover 安全转 waiting('worker_preset_missing') ---
  const baseWorkers = buildEffectiveWorkerRegistry(parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-peer', adapter: 'agy-acp', label: '热移除目标' }],
  }), { source: 'file' });
  const mutableWorkers = {
    revision: baseWorkers.revision,
    source: 'test',
    workers: [...baseWorkers.workers],
    byId: { ...baseWorkers.byId },
    warnings: [],
  };
  let r4Mode = 'ask_peer';
  const hR4 = makeHarness({
    workersState: mutableWorkers,
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          // 在 m1 结束前热移除目标 custom-peer 预设
          delete mutableWorkers.byId['custom-peer'];
          mutableWorkers.workers = mutableWorkers.workers.filter((w) => w.id !== 'custom-peer');
          mutableWorkers.revision += 1;
          if (r4Mode === 'ask_peer') {
            finish({
              status: 'completed',
              reportText: '求助已移除预设。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"还在吗"}\n```',
            });
          } else {
            finish({
              status: 'completed',
              reportText: '交棒已移除预设。\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"请接棒"}\n```',
            });
          }
        },
      }),
    ],
  });
  try {
    const askHot = await hR4.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-fp3-r4-ask',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: 'R4 ask_peer 热移除',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'custom-peer', purpose: 'research', access: 'read' },
        ],
      },
    });
    await hR4.engine.waitForIdle();
    const askCase = hR4.store.getCase(askHot.receipt.caseId);
    assert.equal(askCase.state, 'waiting');
    assert.equal(askCase.reason, 'worker_preset_missing');
    assert.equal(askCase.posts.filter((p) => p.kind === 'ask').length, 0, '预设解析失败前不得留孤儿 ask 帖');
    assert.equal(askCase.remainingRuns, 3, '未创建子 Run 不得扣减 ask 预算');

    // 重新加入 custom-peer 测 handover 热移除
    mutableWorkers.byId['custom-peer'] = baseWorkers.byId['custom-peer'];
    mutableWorkers.workers = [...baseWorkers.workers];
    mutableWorkers.revision += 1;
    r4Mode = 'handover';
    const hoHot = await hR4.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-fp3-r4-ho',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: 'R4 handover 热移除',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['m2'] },
          { id: 'm2', profile: 'custom-peer', purpose: 'research', access: 'read' },
        ],
      },
    });
    await hR4.engine.waitForIdle();
    const hoCase = hR4.store.getCase(hoHot.receipt.caseId);
    assert.equal(hoCase.state, 'waiting');
    assert.equal(hoCase.reason, 'worker_preset_missing');
    assert.equal(hoCase.posts.filter((p) => p.kind === 'handover').length, 0, '预设解析失败前不得留孤儿 handover 帖');
    assert.equal(hoCase.remainingRuns, 3, '未创建接棒 Run 不得扣减预算');
  } finally {
    await hR4.cleanup();
    cleanupDir(projectDir);
    cleanupDir(repoDir);
  }
});

test('12. Fix Pass 3 回归（P1-1/P1-2/P1-7/P1-8/P1-9/P1-11/P1-13）：超长报告真实末尾解析、启前键互斥、pause→resume 防误停、stop 阻断后继、切段退 hold 与顺序 salon 优先上一席', async () => {
  const repoDir = createTempGitRepo();
  const projectDir = makeTempDir('ovsr-v4-fp3-p1-');
  const wtBaseDir = makeTempDir('ovsr-v4-fp3-wt-');

  // --- P1-1: >512 KiB reportPath 真实末尾 ovsr-action 解析与截断诚实停步 ---
  let p11Mode = 'valid_tail';
  const hP11 = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          const dir = path.join(hP11.runsDir, spec.runId);
          fs.mkdirSync(dir, { recursive: true });
          const rp = path.join(dir, 'report.md');
          const prefix = '中'.repeat(180_000); // ~540 KiB UTF-8 > 512 KiB
          if (p11Mode === 'valid_tail') {
            fs.writeFileSync(rp, `${prefix}\n\n\`\`\`ovsr-action\n{"action":"ask_human","question":"超长尾部拍板"}\n\`\`\`\n`, 'utf8');
          } else {
            fs.writeFileSync(rp, `${prefix}\n纯超长正文无控制块。\n`, 'utf8');
          }
          finish({ status: 'completed', result: { reportPath: rp, preview: 'truncated' } });
        },
      }),
    ],
  });
  try {
    const validTail = await hP11.engine.startCase({
      input: { action: 'start', requestId: 'req-p11-tail-ok', template: 'single', brief: 'valid tail', projectPath: projectDir, members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }] },
    });
    await hP11.engine.waitForIdle();
    const vtCase = hP11.store.getCase(validTail.receipt.caseId);
    assert.equal(vtCase.state, 'waiting');
    assert.equal(vtCase.reason, 'ask_human');

    p11Mode = 'prose_nonsingle';
    const proseSal = await hP11.engine.startCase({
      input: { action: 'start', requestId: 'req-p11-tail-prose', template: 'salon', startMode: 'sequential', maxRuns: 3, brief: 'prose', projectPath: projectDir, members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' }] },
    });
    await hP11.engine.waitForIdle();
    const psCase = hP11.store.getCase(proseSal.receipt.caseId);
    assert.equal(psCase.state, 'waiting');
    assert.equal(psCase.reason, 'action_parse_incomplete');
    assert.equal(psCase.runs.length, 1, '非单发超长截断未确认完整性时绝不得按隐式 complete 推进下一席');
  } finally {
    await hP11.cleanup();
  }

  // --- P1-2: 启动前可确定资源键（codex-thread 与 Hermes project 共享记忆域）先登记后启动 ---
  let gptStarts = 0;
  let hermesStarts = 0;
  let releaseGpt;
  let releaseHermes;
  const workersProj = buildEffectiveWorkerRegistry(parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-h-proj', adapter: 'hermes-acp', memoryScope: 'project' }],
  }), { source: 'file' });
  const hP12 = makeHarness({
    workersState: workersProj,
    drivers: [
      createMockDriver({
        id: 'codex-gpt',
        onStart: async () => {
          gptStarts += 1;
          await new Promise((r) => { releaseGpt = r; });
        },
      }),
      createMockDriver({
        id: 'hermes-acp',
        onStart: async () => {
          hermesStarts += 1;
          await new Promise((r) => { releaseHermes = r; });
        },
      }),
    ],
  });
  try {
    await hP12.engine.startCase({
      input: { action: 'start', requestId: 'req-p12-gpt-1', template: 'single', threadId: 'thr-conc-1', brief: 'gpt 1', projectPath: projectDir, members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }] },
    });
    await assert.rejects(
      () => hP12.engine.startCase({
        input: { action: 'start', requestId: 'req-p12-gpt-2', template: 'single', threadId: 'thr-conc-1', brief: 'gpt 2', projectPath: projectDir, members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }] },
      }),
      (e) => e?.code === ERROR_CODES.BUSY,
    );
    await waitFor(() => gptStarts === 1, { label: 'gpt 1 started' });
    assert.equal(gptStarts, 1);

    await hP12.engine.startCase({
      input: { action: 'start', requestId: 'req-p12-hm-1', template: 'single', brief: 'hm 1', projectPath: projectDir, members: [{ id: 'h1', profile: 'custom-h-proj', purpose: 'research', access: 'read' }] },
    });
    await assert.rejects(
      () => hP12.engine.startCase({
        input: { action: 'start', requestId: 'req-p12-hm-2', template: 'single', brief: 'hm 2', projectPath: projectDir, members: [{ id: 'h2', profile: 'custom-h-proj', purpose: 'research', access: 'read' }] },
      }),
      (e) => e?.code === ERROR_CODES.BUSY,
    );
    await waitFor(() => hermesStarts === 1, { label: 'hermes 1 started' });
    assert.equal(hermesStarts, 1);
  } finally {
    releaseGpt?.();
    releaseHermes?.();
    await hP12.cleanup();
  }

  // --- P1-8: pause→resume 期间旧段异步建树失败（非 STALE_CONTROL）绝不把新段打回 waiting ---
  let failOldPrep;
  let oldPrepStartedResolve;
  const oldPrepStarted = new Promise((r) => { oldPrepStartedResolve = r; });
  let wtPrepCall = 0;
  const fakeWtMgr = {
    async prepareWorktree() {
      wtPrepCall += 1;
      if (wtPrepCall === 1) {
        oldPrepStartedResolve();
        await new Promise((_res, rej) => { failOldPrep = rej; });
      }
      return { worktreePath: path.join(wtBaseDir, 'wt-ok'), worktreeCwd: path.join(wtBaseDir, 'wt-ok'), cwdRel: '', repoKey: 'repo:p18', baseline: { commitRef: 'abc123' }, worktreeLifecycle: {} };
    },
    async attachExistingWorktree() { return { worktreeCwd: path.join(wtBaseDir, 'wt-ok'), repoKey: 'repo:p18' }; },
  };
  const hP18 = makeHarness({
    worktreeManager: fakeWtMgr,
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async () => { await delay(500); },
      }),
    ],
  });
  try {
    const startP = hP18.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p18-seg',
        template: 'review_loop',
        workspace: { mode: 'worktree' },
        brief: 'pause resume 保护新段',
        projectPath: repoDir,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await oldPrepStarted;
    const paused = await hP18.engine.controlCase({
      input: { action: 'pause', requestId: 'req-p18-pause', caseId: hP18.store.listCases().cases[0].id, expectedRevision: 1 },
    });
    const resumed = await hP18.engine.controlCase({
      input: { action: 'resume', requestId: 'req-p18-resume', caseId: paused.receipt.caseId, expectedRevision: paused.receipt.revision, next: 'continue' },
    });
    assert.equal(resumed.receipt.segment, 2);
    assert.equal(resumed.case.state, 'running');
    failOldPrep(new Error('old_segment_git_worktree_failed'));
    await assert.rejects(() => startP);
    const seg2After = hP18.store.getCase(paused.receipt.caseId);
    assert.equal(seg2After.segment, 2);
    assert.equal(seg2After.state, 'running', '旧段建树失败绝不得把新段打回 waiting');
  } finally {
    failOldPrep?.(new Error('cleanup'));
    await hP18.cleanup();
  }

  // --- P1-9: stopRun(parent) 与含 ask_peer 的 completed 竞争：保留报告与终态，禁止后继 Run ---
  let releaseP19;
  let p19ReadyResolve;
  const hP19 = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1') {
            setStop(() => {
              // 模拟驱动在停止竞争下返回带 ask_peer 的 completed 终态
              finish({ status: 'completed', reportText: '竞态完成原文\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"不应发出"}\n```' });
              releaseP19?.();
            });
            p19ReadyResolve();
            await new Promise((r) => { releaseP19 = r; });
            return;
          }
          throw new Error('SUCCESSOR_RUN_MUST_NOT_LAUNCH');
        },
      }),
    ],
  });
  try {
    const ready = new Promise((r) => { p19ReadyResolve = r; });
    const startRes = await hP19.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p19-ask_peer',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: 'P1-9 ask_peer',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'], canHandover: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await ready;
    const parentRunId = hP19.store.getCase(startRes.receipt.caseId).runs[0].id;
    await hP19.engine.stopRun({ runId: parentRunId, reason: 'stop_race' });
    await hP19.engine.waitForIdle();
    const after = hP19.store.getCase(startRes.receipt.caseId);
    assert.equal(after.state, 'waiting');
    assert.equal(after.runs.length, 1, 'ask_peer 竞争不得创建任何后继 Run');
    assert.equal(after.runs[0].status, 'completed', '保留真实 completed 终态');
    const art = hP19.store.readArtifact({ runId: parentRunId, kind: 'report' });
    assert.ok(art.content.includes('竞态完成原文'));
  } finally {
    releaseP19?.();
    await hP19.cleanup();
  }

  // --- P1-11: 切段退回旧在途 ask 返航预留 ---
  let releaseHoldM2;
  const hP111 = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.origPhase) {
            finish({
              status: 'completed',
              reportText: '问 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"跨段在途"}\n```',
            });
            return;
          }
          if (spec.memberId === 'm2') {
            await new Promise((r) => { releaseHoldM2 = r; });
            finish({ status: 'completed', reportText: 'm2 晚答' });
            return;
          }
          finish({ status: 'completed', reportText: 'seg2 done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  try {
    // 切段退回旧段仍在途的 ask 返航预留
    const holdRes = await hP111.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p111-seg-refund',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 4,
        brief: '切段退 hold',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await waitFor(() => {
      const c = hP111.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
      return Object.keys(c.returnHolds).length === 1;
    }, { label: 'hold reserved while m2 in-flight' });
    const mid = hP111.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(mid.remainingRuns, 1); // maxRuns=4 - m1(1) - ask(m2=1 + hold=1) = 1
    const paused = await hP111.engine.controlCase({
      input: { action: 'pause', requestId: 'req-p111-sr-p', caseId: mid.id, expectedRevision: mid.revision },
    });
    // resume(continue) 切到 segment 2：旧段 m2 仍在途，hold(1) 必须退回（1 + 1 - newTurn(1) = 1）
    await hP111.engine.controlCase({
      input: { action: 'resume', requestId: 'req-p111-sr-r', caseId: mid.id, expectedRevision: paused.receipt.revision, next: 'continue' },
    });
    await hP111.engine.waitForIdle();
    const afterSeg2 = hP111.store.getCase(mid.id, { viewer: 'internal_gather' });
    assert.deepEqual(afterSeg2.returnHolds, {}, '切段必须清空旧段在途 ask returnHolds');
    assert.equal(afterSeg2.remainingRuns, 1, '旧段在途 hold=1 必须退回预算');
    releaseHoldM2();
    await hP111.engine.waitForIdle();
  } finally {
    releaseHoldM2?.();
    await hP111.cleanup();
  }

  // --- P1-13: 端到端长历史顺序 salon 必保留紧邻上一席原文（累计 > CASE_REPLIES_TOTAL_CHARS=24576 字符）---
  let turnIdx = 0;
  let lastSeatPrompt = '';
  const hP113 = makeHarness({
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          turnIdx += 1;
          if (turnIdx <= 5) {
            finish({ status: 'completed', reportText: `HIST_${turnIdx}_${String.fromCharCode(0x41 + turnIdx).repeat(10000)}` });
            return;
          }
          if (turnIdx === 6) {
            finish({ status: 'completed', reportText: 'IMMEDIATE_PREV_SEAT_TOKEN_98765' });
            return;
          }
          lastSeatPrompt = spec.rawPrompt;
          finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  try {
    await hP113.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-p113-e2e-sal',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 8,
        brief: '长历史顺序研讨上一席优先',
        projectPath: projectDir,
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await hP113.engine.waitForIdle();
    assert.ok(lastSeatPrompt.includes('IMMEDIATE_PREV_SEAT_TOKEN_98765'), '顺序 salon 第 7 席必须看到紧邻第 6 席原文');
    assert.equal(lastSeatPrompt.includes('HIST_1_'), false, '超出 24576 字符预算时最旧历史应被诚实裁剪');
    assert.ok(lastSeatPrompt.includes('[材料不完整提醒]'), '裁剪历史后必须诚实披露材料不完整');
  } finally {
    await hP113.cleanup();
    cleanupDir(wtBaseDir);
    cleanupDir(projectDir);
    cleanupDir(repoDir);
  }
});

test('13. 最终收口回归（P1-2/P1-9/N2–N5）：引擎端到端精准覆盖', async () => {
  const projectDir = makeTempDir('ovsr-v4-final-proj-');
  const repoDir = createTempGitRepo();
  const wtBaseDir = makeTempDir('ovsr-v4-final-wt-');
  try {
    // --- ① P1-2: blind_parallel 首轮 run 记忆域留下旧键后，次轮切换 project 记忆域仍推导并触发 BUSY ---
    let holdOtherCase;
    let otherStartedRes;
    const otherStarted = new Promise((r) => { otherStartedRes = r; });
    let allowBlindPeerFinish;
    const blindPeerGate = new Promise((r) => { allowBlindPeerFinish = r; });
    let h1BlindBoundRes;
    const h1BlindBound = new Promise((r) => { h1BlindBoundRes = r; });
    let h1BlindRunId = null;
    const workersProj = buildEffectiveWorkerRegistry(parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-h-proj', adapter: 'hermes-acp', memoryScope: 'project' }],
    }), { source: 'file' });
    let salonRound2Started = false;
    const hP12 = makeHarness({
      workersState: workersProj,
      drivers: [
        createMockDriver({
          id: 'hermes-acp',
          onStart: async (spec, ctx, { finish }) => {
            if (spec.input?.brief === 'HOLD_PROJ_MEM') {
              await ctx.beforeSend({});
              otherStartedRes();
              await new Promise((r) => { holdOtherCase = r; });
              finish({ status: 'completed', reportText: 'holder done' });
              return;
            }
            if (spec.input?.phase === 'salon_blind') {
              h1BlindRunId = spec.runId;
              // 模拟首轮盲写 bound 回报 run 记忆域并写入成员历史绑定
              await ctx.beforeSend({ memoryKey: `hermes-home:fake-run-${spec.runId}` });
              h1BlindBoundRes();
              finish({ status: 'completed', reportText: 'blind round 1 done' });
              return;
            }
            salonRound2Started = true;
            finish({ status: 'completed', reportText: 'should not run' });
          },
        }),
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `a-${spec.runId}` });
            await blindPeerGate;
            finish({ status: 'completed', reportText: 'peer blind done' });
          },
        }),
      ],
    });
    try {
      // 先启动 salon（blind_parallel 首轮使用 run 域，不与外部 project 域冲突）
      const salRes = await hP12.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-p12-sal',
          template: 'salon',
          startMode: 'blind_parallel',
          maxRuns: 4,
          brief: '盲写转项目记忆域冲突',
          projectPath: projectDir,
          members: [
            { id: 'h1', profile: 'custom-h-proj', purpose: 'research', access: 'read' },
            { id: 'a1', profile: 'worker', purpose: 'research', access: 'read' },
          ],
        },
      });
      await h1BlindBound;
      const midSalMember = hP12.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' }).members.find((m) => m.id === 'h1');
      assert.equal(midSalMember.memoryKey, `hermes-home:fake-run-${h1BlindRunId}`, '确认首轮盲写已将旧 run 记忆键写入成员历史绑定');
      // 在齐卷进次轮前，先占住该 project 记忆域
      await hP12.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-p12-hold',
          template: 'single',
          brief: 'HOLD_PROJ_MEM',
          projectPath: projectDir,
          members: [{ id: 'holder', profile: 'custom-h-proj', purpose: 'research', access: 'read' }],
        },
      });
      await otherStarted;
      allowBlindPeerFinish();
      await waitFor(() => {
        const c = hP12.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' });
        return c.state === 'waiting';
      }, { label: 'salon blocked on round 2 project memory BUSY' });
      const salAfter = hP12.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' });
      assert.equal(salAfter.state, 'waiting');
      assert.equal(salAfter.reason, 'memory_key_busy');
      assert.equal(salonRound2Started, false, '次轮切换 project 记忆域冲突时绝不得跳过推导启动');
      holdOtherCase();
      await hP12.engine.waitForIdle();
    } finally {
      allowBlindPeerFinish?.();
      holdOtherCase?.();
      await hP12.cleanup();
    }

    // --- ② P1-9: 父 Run 已 completed，但交棒在异步重挂/探测期间被 stopRun(parent) 拦停不启后继 ---
    let releaseHandoverAttach;
    let handoverAttachEnteredRes;
    const handoverAttachEntered = new Promise((r) => { handoverAttachEnteredRes = r; });
    let successorStarted = false;
    const fakeWtMgrHandover = {
      async prepareWorktree() {
        return { worktreePath: path.join(wtBaseDir, 'wt-p19-ho'), worktreeCwd: path.join(wtBaseDir, 'wt-p19-ho'), cwdRel: '', repoKey: 'repo:p19ho', baseline: { commitRef: 'abc123' }, worktreeLifecycle: {} };
      },
      async attachExistingWorktree() {
        handoverAttachEnteredRes();
        await new Promise((r) => { releaseHandoverAttach = r; });
        return { worktreeCwd: path.join(wtBaseDir, 'wt-p19-ho'), repoKey: 'repo:p19ho' };
      },
    };
    const hP19Ho = makeHarness({
      worktreeManager: fakeWtMgrHandover,
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `ho-${spec.runId}` });
            if (spec.memberId === 'm1') {
              finish({
                status: 'completed',
                reportText: '父完成交棒原文\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"继续收尾"}\n```',
              });
              return;
            }
            successorStarted = true;
            finish({ status: 'completed', reportText: 'successor should never start' });
          },
        }),
      ],
    });
    try {
      const hoStart = await hP19Ho.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-p19-ho',
          template: 'review_loop',
          maxRuns: 4,
          workspace: { mode: 'worktree' },
          brief: '交棒重挂期间被 stopRun(parent) 拦停',
          projectPath: repoDir,
          members: [
            { id: 'm1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['m2'] },
            { id: 'm2', role: 'reviewer', profile: 'worker', purpose: 'implement', access: 'write' },
          ],
        },
      });
      await handoverAttachEntered;
      const parentRunId = hP19Ho.store.getCase(hoStart.receipt.caseId).runs[0].id;
      assert.equal(hP19Ho.store.getRun(parentRunId).status, 'completed', '此时父 Run 已落终态 completed');
      const stopPromise = hP19Ho.engine.stopRun({ runId: parentRunId, reason: 'stop_during_ho' });
      await delay(30);
      releaseHandoverAttach();
      const stopRes = await stopPromise;
      await hP19Ho.engine.waitForIdle();
      assert.equal(stopRes.status, 'completed');
      assert.deepEqual(stopRes.unresolvedRunIds, []);
      const afterHo = hP19Ho.store.getCase(hoStart.receipt.caseId, { viewer: 'internal_gather' });
      assert.equal(afterHo.state, 'waiting');
      assert.equal(afterHo.runs.length, 1, '绝不得预留或启动后继交棒 Run');
      assert.equal(afterHo.posts.some((p) => p.kind === 'handover'), false, '绝不得落账 handover 帖');
      assert.equal(successorStarted, false);
    } finally {
      releaseHandoverAttach?.();
      await hP19Ho.cleanup();
    }

    // --- ③ N2: 失败盲审后 resume(next='review') 成功重审且旧答卷仍永久封存 ---
    let r1Attempt = 0;
    let r2Attempt = 0;
    const hN2 = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `n2-${spec.runId}` });
            if (spec.input?.phase === 'implement') {
              finish({ status: 'completed', reportText: 'impl v1' });
              return;
            }
            if (spec.memberId === 'r1') {
              r1Attempt += 1;
              finish({ status: 'completed', reportText: r1Attempt === 1 ? 'SECRET_Q1_R1_REPORT' : 'PUBLIC_Q2_R1_APPROVED 无需修改' });
              return;
            }
            r2Attempt += 1;
            if (r2Attempt === 1) {
              finish({ status: 'failed', reason: 'r2_failed', message: 'r2 crash' });
              return;
            }
            finish({ status: 'completed', reportText: 'PUBLIC_Q2_R2_APPROVED 无需修改' });
          },
        }),
      ],
    });
    try {
      const cN2 = await hN2.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-n2-e2e',
          template: 'review_loop',
          maxRuns: 6,
          brief: '失败盲审重审闭环',
          projectPath: projectDir,
          members: [
            { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
            { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
            { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          ],
        },
      });
      await hN2.engine.waitForIdle();
      const midN2 = hN2.store.getCase(cN2.receipt.caseId, { viewer: 'external' });
      assert.equal(midN2.state, 'waiting');
      assert.equal(midN2.reason, 'review_incomplete');
      const q1Id = midN2.currentQ;

      await hN2.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-fin-n2-resume',
          caseId: midN2.id,
          expectedRevision: midN2.revision,
          next: 'review',
        },
      });
      await hN2.engine.waitForIdle();
      const endN2 = hN2.store.getCase(midN2.id, { viewer: 'external' });
      assert.equal(endN2.state, 'waiting');
      assert.equal(endN2.reason, 'review_completed');
      assert.notEqual(endN2.currentQ, q1Id);

      const oldQ1Reply = endN2.posts.find((p) => p.kind === 'reply' && p.refPostId === q1Id);
      assert.equal(oldQ1Reply.hidden, true);
      assert.equal(oldQ1Reply.blindPending, true);
      const oldQ1Art = hN2.store.readArtifact({ runId: oldQ1Reply.sourceRunId, kind: 'report', viewer: 'external' });
      assert.equal(oldQ1Art.blindPending, true);
      assert.equal(oldQ1Art.content, null);

      const newQ2Reply = endN2.posts.find((p) => p.kind === 'reply' && p.refPostId === endN2.currentQ && p.fromMember === 'r1');
      assert.equal(newQ2Reply.blindPending, undefined);
      const newQ2Art = hN2.store.readArtifact({ runId: newQ2Reply.sourceRunId, kind: 'report', viewer: 'external' });
      assert.ok(newQ2Art.content.includes('PUBLIC_Q2_R1_APPROVED'));
    } finally {
      await hN2.cleanup();
    }

    // --- ⑥ N3: single 停止竞争撞上 ask_human 时转 waiting 不自动关闭 ---
    let n3ReadyRes;
    const n3Ready = new Promise((r) => { n3ReadyRes = r; });
    let releaseN3Stop;
    const n3StopGate = new Promise((r) => { releaseN3Stop = r; });
    const hN3 = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish, setStop }) => {
            await ctx.beforeSend({ sessionId: `n3-${spec.runId}` });
            setStop(async () => {
              await n3StopGate;
              finish({
                status: 'completed',
                reportText: '需要人工决定\n\n```ovsr-action\n{"action":"ask_human","question":"选方案A还是B？"}\n```',
              });
            });
            n3ReadyRes();
          },
        }),
      ],
    });
    try {
      const cN3 = await hN3.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-n3-askhuman',
          template: 'single',
          brief: 'single 停止撞 ask_human',
          projectPath: projectDir,
          members: [{ id: 'w1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
      });
      await n3Ready;
      const runIdN3 = hN3.store.getCase(cN3.receipt.caseId).runs[0].id;
      const stopP = hN3.engine.stopRun({ runId: runIdN3, reason: 'stop_race_ask_human' });
      await delay(20);
      releaseN3Stop();
      await stopP;
      await hN3.engine.waitForIdle();
      const afterN3 = hN3.store.getCase(cN3.receipt.caseId);
      assert.equal(afterN3.state, 'waiting', '停止撞 ask_human 严禁自动关闭接受交版');
      assert.equal(afterN3.reason, 'ask_human');
    } finally {
      releaseN3Stop?.();
      await hN3.cleanup();
    }

    // --- ⑦ N4: 轮内答疑 >16 KiB（24 KiB）完整读取与 >64 KiB（72 KiB）显式 truncated 披露 ---
    const workersInline = buildEffectiveWorkerRegistry(parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-inline', adapter: 'agy-acp', inlinePeer: true }],
    }), { source: 'file' });
    let peerRes24k = null;
    let peerRes72k = null;
    let hN4;
    hN4 = makeHarness({
      workersState: workersInline,
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          capabilities: { inlinePeer: true, stop: 'process' },
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `n4-${spec.runId}` });
            if (spec.memberId === 'p1') {
              if (peerRes24k && peerRes72k) {
                finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
                return;
              }
              const parentTok = readCliFlagValue(spec.mcpServers?.[0]?.args, '--peer-token');
              // 通过 handlePeerAsk 依次触发 24 KiB 与 72 KiB 答疑
              peerRes24k = await hN4.engine.handlePeerAsk({
                instanceId: 'inst-1',
                runId: spec.runId,
                peerToken: parentTok,
                to: 'p2',
                question: 'REPLY_24K',
              });
              peerRes72k = await hN4.engine.handlePeerAsk({
                instanceId: 'inst-1',
                runId: spec.runId,
                peerToken: parentTok,
                to: 'p2',
                question: 'REPLY_72K',
              });
              finish({ status: 'completed', reportText: 'inline parent done\n\n```ovsr-action\n{"action":"complete"}\n```' });
              return;
            }
            const q = String(spec.input?.question || '');
            if (q.includes('REPLY_24K')) {
              finish({ status: 'completed', reportText: `${'K'.repeat(24 * 1024)}_END24` });
            } else {
              finish({ status: 'completed', reportText: `${'Z'.repeat(72 * 1024)}_END72` });
            }
          },
        }),
      ],
      peerServerConfig: { port: 12345, instanceId: 'inst-1' },
    });
    try {
      await hN4.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-n4-inline-sal',
          template: 'salon',
          startMode: 'sequential',
          peerMode: 'inline',
          maxRuns: 5,
          brief: '轮内答疑大文本测试',
          projectPath: projectDir,
          members: [
            { id: 'p1', profile: 'custom-inline', purpose: 'research', access: 'read', canAsk: ['p2'] },
            { id: 'p2', profile: 'worker', purpose: 'research', access: 'read' },
          ],
        },
      });
      await waitFor(() => peerRes24k && peerRes72k, { label: 'both inline peer replies received' });
      await hN4.engine.waitForIdle();
      assert.equal(peerRes24k.ok, true);
      assert.equal(peerRes24k.truncated, undefined);
      assert.ok(peerRes24k.reply.endsWith('_END24'), '24 KiB 答疑须完整返回');
      assert.equal(peerRes72k.ok, true);
      assert.equal(peerRes72k.truncated, true);
      assert.ok(peerRes72k.totalBytes > 65536);
      assert.equal(peerRes72k.nextOffset, 65536);
      assert.equal(typeof peerRes72k.reportPath, 'string');
      assert.equal(peerRes72k.postId, peerRes72k.replyPostId);
    } finally {
      await hN4.cleanup();
    }

    // --- ⑧ N5: 评审正文第二段 Verdict: revise 被准确识别并持久化 verdict 触发返工 ---
    let n5ReworkStarted = false;
    const hN5 = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `n5-${spec.runId}` });
            if (spec.input?.phase === 'implement') {
              finish({ status: 'completed', reportText: 'impl v1' });
              return;
            }
            if (spec.input?.phase === 'review') {
              // 第一段 > 400 字符确保超出 preview，第二段出现 Verdict: revise
              finish({
                status: 'completed',
                reportText: `${'概述说明'.repeat(120)}\n\nVerdict: revise\n请修正边界条件。`,
              });
              return;
            }
            n5ReworkStarted = true;
            finish({ status: 'completed', reportText: 'rework done' });
          },
        }),
      ],
    });
    try {
      const cN5 = await hN5.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-fin-n5-revise',
          template: 'review_loop',
          maxRuns: 5,
          maxReworks: 1,
          brief: '识别第二段 Verdict: revise 触发返工',
          projectPath: projectDir,
          members: [
            { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
            { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          ],
        },
      });
      await hN5.engine.waitForIdle();
      const endN5 = hN5.store.getCase(cN5.receipt.caseId, { viewer: 'internal_gather' });
      const revReply = endN5.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
      assert.equal(revReply.payload.verdict, 'changes_requested');
      assert.equal(n5ReworkStarted, true, '必须识别第二段 Verdict: revise 触发返工');
      assert.equal(endN5.reason, 'rework_completed');
    } finally {
      await hN5.cleanup();
    }
  } finally {
    cleanupDir(wtBaseDir);
    cleanupDir(projectDir);
    cleanupDir(repoDir);
  }
});

test('14. 终审微调回归（P1-A 沙龙重审防泄露 / N2 单席盲审重审 / P1-C consult 重审暂停后 publish）', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-final5-'));
  try {
    // ① N2: 单席 consult 独立盲审失败后 resume(next='review') 复用原 Q 成员重审成功（不报 reviewers_missing）
    let singleConsultTry = 0;
    const hConsult1 = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `c1-${spec.runId}` });
            singleConsultTry += 1;
            if (singleConsultTry === 1) {
              finish({ status: 'failed', reason: 'transient_error', message: 'first failed' });
              return;
            }
            finish({ status: 'completed', reportText: 'SINGLE_CONSULT_Q2_OK' });
          },
        }),
      ],
    });
    try {
      const c1Start = await hConsult1.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-final5-n2-c1',
          template: 'consult',
          independentReview: true,
          maxRuns: 3,
          brief: '单席盲审征询失败重审',
          projectPath: projectDir,
          members: [{ id: 'adv1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
      });
      await hConsult1.engine.waitForIdle();
      const c1Wait = hConsult1.store.getCase(c1Start.receipt.caseId);
      assert.equal(c1Wait.state, 'waiting');

      const c1Retry = await hConsult1.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-final5-n2-c1-retry',
          caseId: c1Start.receipt.caseId,
          expectedRevision: c1Wait.revision,
          next: 'review',
          extraRuns: 1,
        },
      });
      assert.equal(c1Retry.case.state, 'running');
      await hConsult1.engine.waitForIdle();
      const c1After = hConsult1.store.getCase(c1Start.receipt.caseId);
      assert.equal(c1After.state, 'waiting');
      assert.notEqual(c1After.reason, 'reviewers_missing');
      assert.ok(c1After.posts.some((p) => p.kind === 'broadcast' && p.payload?.replies?.length === 1));
    } finally {
      await hConsult1.cleanup();
    }

    // ④ P1-A: salon 失败重审保持 salon_blind 语义，在齐卷广播前绝不进入顺序轮转或向另一席泄露未公开答卷
    let salonBCount = 0;
    let releaseSalonBQ2;
    const salonBQ2Gate = new Promise((r) => { releaseSalonBQ2 = r; });
    const receivedPromptsB = [];
    const hSalonRetry = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `sr-${spec.runId}` });
            if (spec.memberId === 'p1') {
              finish({ status: 'completed', reportText: `SECRET_SALON_P1_${spec.input?.phase}_${spec.runId}` });
              return;
            }
            receivedPromptsB.push(String(spec.prompt || spec.rawPrompt || ''));
            salonBCount += 1;
            if (salonBCount === 1) {
              finish({ status: 'failed', reason: 'peer_b_crash', message: 'Q1 B failed' });
              return;
            }
            if (salonBCount === 2) {
              await salonBQ2Gate;
              finish({ status: 'completed', reportText: 'SALON_P2_Q2_DONE' });
              return;
            }
            finish({ status: 'completed', reportText: 'SALON_P2_TURN_DONE\n```ovsr-action\n{"action":"complete"}\n```' });
          },
        }),
      ],
    });
    try {
      const sStart = await hSalonRetry.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-final5-p1a-start',
          template: 'salon',
          startMode: 'blind_parallel',
          maxRuns: 8,
          brief: '沙龙盲写首轮失败重审防泄露',
          projectPath: projectDir,
          members: [
            { id: 'p1', profile: 'worker', purpose: 'research', access: 'read' },
            { id: 'p2', profile: 'worker', purpose: 'research', access: 'read' },
          ],
        },
      });
      await hSalonRetry.engine.waitForIdle();
      const sWait = hSalonRetry.store.getCase(sStart.receipt.caseId);
      assert.equal(sWait.state, 'waiting');

      await hSalonRetry.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-final5-p1a-retry',
          caseId: sStart.receipt.caseId,
          expectedRevision: sWait.revision,
          next: 'review',
          extraRuns: 2,
        },
      });
      // 等待 p1 的 Q2 已结算而 p2 的 Q2 仍在门闩阻塞
      const waitDeadline = Date.now() + 3000;
      while (Date.now() < waitDeadline) {
        const snap = hSalonRetry.store.getCase(sStart.receipt.caseId, { viewer: 'internal_gather' });
        const q2Runs = snap.runs.filter((r) => r.segment === 2);
        if (q2Runs.some((r) => r.memberId === 'p1' && r.status === 'completed')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const midSnapInt = hSalonRetry.store.getCase(sStart.receipt.caseId, { viewer: 'internal_gather' });
      const midSnapExt = hSalonRetry.store.getCase(sStart.receipt.caseId, { viewer: 'external' });
      const q2RunsInt = midSnapInt.runs.filter((r) => r.segment === 2);
      const q2RunsExt = midSnapExt.runs.filter((r) => r.segment === 2);
      assert.equal(q2RunsInt.length, 2, 'p1 完成后在 p2 齐卷前绝不得启动额外顺序轮次');
      assert.equal(q2RunsInt.every((r) => r.input?.phase === 'salon_blind'), true, '重审必须保持 salon_blind 阶段');
      assert.equal(q2RunsExt.every((r) => r.hidden === true || r.blindPending === true), true, '外部视角齐卷前必须屏蔽盲审 Run');
      assert.equal(receivedPromptsB.some((txt) => txt.includes('SECRET_SALON_P1_')), false, 'p2 在齐卷前绝不得收到 p1 的未公开盲写内容');

      releaseSalonBQ2();
      await hSalonRetry.engine.waitForIdle();
      const finalSnap = hSalonRetry.store.getCase(sStart.receipt.caseId, { viewer: 'external' });
      assert.ok(finalSnap.posts.some((p) => p.kind === 'broadcast' && p.segment === 2), '齐卷后必须写入 Q2 广播');
    } finally {
      releaseSalonBQ2?.();
      await hSalonRetry.cleanup();
    }

    // ⑤ P1-C: consult 盲审 Q1 失败 → resume(next='review') 推进 current_q 至 Q2 → Q2 末答前暂停 → 齐卷后 resume(next='publish') 成功公开 Q2 且 Q1 仍封存
    let p1cTry = 0;
    let markP1cQ2Started;
    const p1cQ2Started = new Promise((r) => { markP1cQ2Started = r; });
    let releaseP1cQ2;
    const p1cQ2Gate = new Promise((r) => { releaseP1cQ2 = r; });
    const hP1c = makeHarness({
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `p1c-${spec.runId}` });
            p1cTry += 1;
            if (p1cTry === 1) {
              finish({ status: 'failed', reason: 'q1_fail', message: 'Q1 failed' });
              return;
            }
            markP1cQ2Started();
            await p1cQ2Gate;
            finish({ status: 'completed', reportText: 'P1C_Q2_PUBLISHED_BODY' });
          },
        }),
      ],
    });
    try {
      const p1cStart = await hP1c.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-p1c-start',
          template: 'consult',
          independentReview: true,
          maxRuns: 4,
          brief: 'P1-C consult 重审推进 current_q 并支持暂停后 publish',
          projectPath: projectDir,
          members: [{ id: 'adv1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
      });
      await hP1c.engine.waitForIdle();
      const afterQ1Fail = hP1c.store.getCase(p1cStart.receipt.caseId);
      const q1Id = afterQ1Fail.currentQ;
      assert.equal(afterQ1Fail.state, 'waiting');

      const retryRes = await hP1c.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-p1c-retry',
          caseId: p1cStart.receipt.caseId,
          expectedRevision: afterQ1Fail.revision,
          next: 'review',
          extraRuns: 1,
        },
      });
      await p1cQ2Started;
      const duringQ2 = hP1c.store.getCase(p1cStart.receipt.caseId);
      assert.notEqual(duringQ2.currentQ, q1Id, 'consult 失败重审必须推进 current_q 指向 Q2');
      const q2Id = duringQ2.currentQ;

      // 在 Q2 末答前暂停
      const paused = await hP1c.engine.controlCase({
        input: {
          action: 'pause',
          requestId: 'req-p1c-pause',
          caseId: p1cStart.receipt.caseId,
          expectedRevision: retryRes.case.revision,
          reason: 'pause_before_q2_reply',
        },
      });
      assert.equal(paused.case.state, 'waiting');

      // 放行 Q2 答卷（暂停期间入账但不自动公开）
      releaseP1cQ2();
      await hP1c.engine.waitForIdle();
      const pausedWithReply = hP1c.store.getCase(p1cStart.receipt.caseId, { viewer: 'external' });
      assert.equal(pausedWithReply.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2Id), false);

      // 恢复 publish 成功公开 Q2
      await hP1c.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-p1c-publish',
          caseId: p1cStart.receipt.caseId,
          expectedRevision: pausedWithReply.revision,
          next: 'publish',
        },
      });
      await hP1c.engine.waitForIdle();
      const published = hP1c.store.getCase(p1cStart.receipt.caseId, { viewer: 'external' });
      assert.ok(published.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2Id), '恢复 publish 必须成功广播 Q2');
      assert.equal(published.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1Id), false, '旧失败 Q1 仍无广播');
    } finally {
      releaseP1cQ2?.();
      await hP1c.cleanup();
    }
  } finally {
    cleanupDir(projectDir);
  }
});

test('回归 Batch A #1b / #6 / #7：hex token + 等号参数与深度/canAsk 门禁、spec.input.title 透传截断、consult 与独立盲审 resume(message) 注入', async () => {
  const projectDir = makeTempDir('ovsr-v4-batcha-');
  const workersInline = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-inline', label: 'Inline AGY', adapter: 'agy-acp', inlinePeer: true }],
    }),
    { source: 'file' },
  );

  try {
    // 1) issueToken 返回 48 位 hex 字符串（绝不以 -- 开头）
    const coord = createPeerAskCoordinator({
      store: {},
      dispatcher: {},
      getInstanceId: () => 'inst-hex',
      launchPeerRun: () => {},
      stopPeerRun: () => {},
    });
    for (let i = 0; i < 20; i += 1) {
      const tok = coord.issueToken(`run-hex-${i}`);
      assert.match(tok, /^[0-9a-f]{48}$/);
      assert.equal(tok.startsWith('--'), false);
    }

    // 2) buildInlinePeerMcpServers：等号传参 + ask_reply/peerDepth>=1/canAsk:[] 不注入
    const baseArgs = {
      caseRecord: { config: { peerMode: 'inline' } },
      member: { id: 'm1', canAsk: ['m2'] },
      workerPreset: { inlinePeer: true },
      runId: 'run-eq-1',
      driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
      peerServerConfig: { command: process.execPath, args: ['run-mcp.mjs'], port: 43210, instanceId: 'inst-eq' },
      peerToken: 'abcdef0123456789',
    };
    const injected = buildInlinePeerMcpServers(baseArgs);
    assert.equal(injected.length, 1);
    assert.deepEqual(injected[0].args, [
      'run-mcp.mjs',
      '--mode=peer',
      '--peer-port=43210',
      '--peer-instance-id=inst-eq',
      '--peer-run-id=run-eq-1',
      '--peer-token=abcdef0123456789',
    ]);
    assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, member: { id: 'm1', canAsk: [] } }), []);
    assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, member: { id: 'm1' } }), []);
    assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, run: { input: { phase: 'ask_reply' } } }), []);
    assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, triggerPost: { kind: 'ask', payload: { peerDepth: 1 } } }), []);
    assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, peerDepth: 1 }), []);

    // 3) prepareRunSpec：single 与多成员 title 注入（<= 120 字符）+ consult resume(continue/review) message 注入 + 按需签发 peerToken
    const h = makeHarness({
      workersState: workersInline,
      peerServerConfig: { port: 43210, instanceId: 'inst-1' },
      drivers: [
        createMockDriver({
          id: 'agy-acp',
          capabilities: { inlinePeer: true, stop: 'process' },
          onStart: async (spec, ctx, { finish }) => {
            recordedSpecs.push(spec);
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            finish({ status: 'completed', reportText: `reply:${spec.memberId}` });
          },
        }),
      ],
    });
    const recordedSpecs = [];
    try {
      // 3a) single 标题直接透传且未配 canAsk 不注入 ovsr-peer
      const singleTitle = '单发标题透传测试';
      const sStart = await h.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-ba-single',
          template: 'single',
          title: singleTitle,
          brief: 'single title test',
          projectPath: projectDir,
          peerMode: 'inline',
          members: [{ id: 'solo', profile: 'custom-inline', purpose: 'research', access: 'read' }],
        },
      });
      await h.engine.waitForIdle();
      const singleSpec = recordedSpecs.find((s) => s.caseId === sStart.receipt.caseId);
      assert.ok(singleSpec);
      assert.equal(singleSpec.input.title, singleTitle);
      assert.equal(singleSpec.mcpServers, undefined, 'canAsk 为空时不得注入 ovsr-peer');

      // 3b) consult 多成员 title + resume(continue, message) + resume(review, message) 均把 message 注入 rawPrompt
      const cStart = await h.engine.startCase({
        input: {
          action: 'start',
          requestId: 'req-ba-consult',
          template: 'consult',
          title: '架构会诊',
          brief: '评估方案 A/B',
          projectPath: projectDir,
          maxRuns: 6,
          members: [
            { id: 'arch', alias: '架构师', profile: 'worker', purpose: 'research', access: 'read' },
            { id: 'sec', alias: '安全专家', profile: 'worker', purpose: 'research', access: 'read' },
          ],
        },
      });
      await h.engine.waitForIdle();
      const initArchSpec = recordedSpecs.find((s) => s.caseId === cStart.receipt.caseId && s.memberId === 'arch');
      assert.equal(initArchSpec.input.title, '架构会诊 · 架构师');

      const afterInit = h.store.getCase(cStart.receipt.caseId);
      const contRes = await h.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-ba-consult-cont',
          caseId: cStart.receipt.caseId,
          expectedRevision: afterInit.revision,
          next: 'continue',
          targetMembers: ['arch'],
          message: 'MSG_CONTINUE_CONSULT_ALPHA',
        },
      });
      await h.engine.waitForIdle();
      const contSpec = recordedSpecs.filter((s) => s.caseId === cStart.receipt.caseId && s.memberId === 'arch').at(-1);
      assert.ok(contSpec.rawPrompt.includes('MSG_CONTINUE_CONSULT_ALPHA'), 'consult resume(continue, message) 必须注入 rawPrompt');

      const afterCont = h.store.getCase(cStart.receipt.caseId);
      await h.engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-ba-consult-rev',
          caseId: cStart.receipt.caseId,
          expectedRevision: afterCont.revision ?? contRes.case.revision,
          next: 'review',
          message: 'MSG_BLIND_REVIEW_BETA',
        },
      });
      await h.engine.waitForIdle();
      const revSpecs = recordedSpecs.slice(-2);
      assert.ok(revSpecs.every((s) => s.rawPrompt.includes('MSG_BLIND_REVIEW_BETA')), 'resume(review, message) 必须注入 rawPrompt');

      // 3c) dispatcher.prepareRunSpec 校验多成员超长 title 截断至 120 字符、salon 独立盲写也注入 extraMsg，且 ask_reply 不调 issuePeerToken
      const disp = createCaseDispatcher({
        store: h.store,
        driverRegistry: h.driverRegistry,
        instanceId: 'inst-1',
        runsDir: h.runsDir,
        workersState: workersInline,
        peerServerConfig: { port: 43210, instanceId: 'inst-1' },
      });
      const nearMaxTitle = '甲'.repeat(118);
      const truncPrepared = disp.prepareRunSpec({
        caseRecord: {
          id: 'case-trunc',
          template: 'consult',
          title: nearMaxTitle,
          brief: 'brief',
          projectId: 'p1',
          projectRoot: projectDir,
          config: { peerMode: 'end_turn', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        },
        run: { id: 'r-trunc', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'consult' } },
        member: { id: 'arch', alias: '架构评审专家', workerId: 'worker' },
        triggerPost: { kind: 'solicit', payload: {} },
        workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
      });
      assert.equal(truncPrepared.spec.input.title.length, 120);
      assert.equal(truncPrepared.spec.input.title, `${nearMaxTitle} · 架构评审专家`.slice(0, 120).trim());
      let tokenIssued = 0;
      const askReplyPrepared = disp.prepareRunSpec({
        caseRecord: {
          id: 'case-tok',
          template: 'consult',
          title: '令牌门禁',
          brief: 'brief',
          projectId: 'p1',
          projectRoot: projectDir,
          config: { peerMode: 'inline', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        },
        run: { id: 'r-ask', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'ask_reply', peerDepth: 1 } },
        member: { id: 'm1', alias: 'A', workerId: 'custom-inline', canAsk: ['m2'] },
        triggerPost: { kind: 'ask', payload: { peerDepth: 1, question: 'q' } },
        workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
        issuePeerToken: () => { tokenIssued += 1; return 'tok-should-not-issue'; },
      });
      assert.equal(tokenIssued, 0, 'ask_reply 不得签发 peerToken');
      assert.deepEqual(askReplyPrepared.mcpServers, []);

      const salonBlindPrepared = disp.prepareRunSpec({
        caseRecord: {
          id: 'case-sal',
          template: 'salon',
          title: '研讨',
          brief: '讨论权衡',
          projectId: 'p1',
          projectRoot: projectDir,
          config: { peerMode: 'end_turn', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        },
        run: { id: 'r-sal-blind', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'salon_blind' } },
        member: { id: 's1', alias: '席位一', workerId: 'worker' },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, message: 'MSG_SALON_BLIND_GAMMA' } },
        workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
        driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
      });
      assert.ok(salonBlindPrepared.spec.rawPrompt.includes('MSG_SALON_BLIND_GAMMA'), 'salon 盲写触发帖 message 必须注入 rawPrompt');
    } finally {
      await h.cleanup();
    }
  } finally {
    cleanupDir(projectDir);
  }
});

test('回归 Batch B #4 / #5：身份与直连提示自动注入（盲审红线）、默认开启 peerMode/inlinePeer、member.inlinePeer=false 禁用与混编 codex-gpt 不阻断', async () => {
  const projectDir = makeTempDir('ovsr-v4-batchb-');
  const defaultWorkers = buildEffectiveWorkerRegistry(null, { source: 'default' });
  const recordedSpecs = [];
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(() => engineRef);

  const h = makeHarness({
    workersState: defaultWorkers,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-1',
    },
    drivers: [
      createMockDriver({
        id: 'agy-acp',
        capabilities: { stop: 'process', inlinePeer: true },
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && spec.caseId === defaultInlineCaseId && !spec.input?.inline) {
            const client = spawnStdioMcpClient(spec.mcpServers[0]);
            try {
              await client.call('initialize', { protocolVersion: '2025-11-25' });
              const resp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '默认开启验证' },
              });
              assert.equal(resp.result.isError, false);
              assert.ok(resp.result.structuredContent.reply.includes('DEFAULT_INLINE_OK'));
            } finally {
              await client.close();
            }
            finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          if (spec.memberId === 'm2') {
            finish({ status: 'completed', reportText: 'DEFAULT_INLINE_OK' });
            return;
          }
          finish({ status: 'completed', reportText: `reply:${spec.memberId}` });
        },
      }),
      createMockDriver({
        id: 'codex-gpt',
        capabilities: { stop: 'protocol', inlinePeer: false },
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ threadId: `t-${spec.runId}` });
          finish({ status: 'completed', reportText: `gpt:${spec.memberId}` });
        },
      }),
    ],
  });
  engineRef = h.engine;
  let defaultInlineCaseId = null;

  try {
    // 1) 未显式传 peerMode 且使用默认 workers 注册表时，salon 默认开启 inlinePeer 并完成轮内往返与提示注入
    const defStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-def-inline',
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 2,
        brief: '默认开启轮内直连',
        projectPath: projectDir,
        members: [
          { id: 'm1', alias: '甲席', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'], canHandover: ['m2'] },
          { id: 'm2', alias: '乙席', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    defaultInlineCaseId = defStart.receipt.caseId;
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const m1Spec = recordedSpecs.find((s) => s.caseId === defaultInlineCaseId && s.memberId === 'm1' && !s.input?.inline);
    assert.ok(m1Spec.mcpServers?.length === 1, '默认配置下 salon worker 应自动注入 ovsr-peer');
    assert.ok(m1Spec.rawPrompt.includes('[成员身份] 你是成员 m1（甲席）'));
    assert.ok(m1Spec.rawPrompt.includes('可求助：m2（乙席）'));
    assert.ok(m1Spec.rawPrompt.includes('可交棒：m2（乙席）'));
    assert.ok(m1Spec.rawPrompt.includes('ask_peer({ to, question, refs? })'), '已挂载轮内工具时应提示 ask_peer 工具');
    assert.ok(m1Spec.rawPrompt.includes('"action":"handover"'), '具备 canHandover 时应给出 handover 尾块示例');
    assert.equal(m1Spec.rawPrompt.includes('"action":"ask_peer"'), false, '已挂载轮内工具时不应冗余输出 ask_peer 尾块示例');

    // ask_reply 答疑轮（深度=1）不重复注入 [成员身份] 或 [协作直连]
    const askReplySpec = recordedSpecs.find((s) => s.caseId === defaultInlineCaseId && s.memberId === 'm2' && s.input?.inline);
    assert.ok(askReplySpec);
    assert.equal(askReplySpec.rawPrompt.includes('[成员身份]'), false);
    assert.equal(askReplySpec.rawPrompt.includes('[协作直连]'), false);

    // 2) 混编 codex-gpt：默认 peerMode='inline' 绝不阻断启动；gpt-expert 静默回落回合末 ovsr-action
    const mixStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-mixed-gpt',
        template: 'consult',
        brief: '混编 AGY 与 GPT',
        projectPath: projectDir,
        members: [
          { id: 'agy', alias: 'AGY 席', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['gpt'] },
          { id: 'gpt', alias: 'GPT 席', profile: 'gpt-expert', purpose: 'research', access: 'read', canAsk: ['agy'] },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const mixAgySpec = recordedSpecs.find((s) => s.caseId === mixStart.receipt.caseId && s.memberId === 'agy');
    const mixGptSpec = recordedSpecs.find((s) => s.caseId === mixStart.receipt.caseId && s.memberId === 'gpt');
    assert.ok(mixAgySpec.mcpServers?.length === 1);
    assert.equal(mixGptSpec.mcpServers, undefined, 'codex-gpt 不支持 inlinePeer 时应静默不注入 ovsr-peer');
    assert.ok(mixGptSpec.rawPrompt.includes('[成员身份] 你是成员 gpt（GPT 席）'));
    assert.ok(mixGptSpec.rawPrompt.includes('{"action":"ask_peer","to":["agy"],"question":"..."}'), '未挂载轮内工具时应回落回合末 ovsr-action 示例');

    // 3) member.inlinePeer: false 明确禁用（既不注入 MCP，也在 handlePeerAsk 拒绝）
    const offStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-member-off',
        template: 'consult',
        brief: '成员级禁用测试',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const offSpec = recordedSpecs.find((s) => s.caseId === offStart.receipt.caseId && s.memberId === 'm1');
    assert.equal(offSpec.mcpServers, undefined, 'member.inlinePeer=false 严禁注入 ovsr-peer');
    assert.ok(offSpec.rawPrompt.includes('{"action":"ask_peer","to":["m2"],"question":"..."}'));

    // handlePeerAsk 同样拒绝 member.inlinePeer=false
    const offCoord = createPeerAskCoordinator({
      store: h.store,
      dispatcher: createCaseDispatcher({
        store: h.store,
        driverRegistry: h.driverRegistry,
        workersState: defaultWorkers,
        instanceId: 'inst-1',
      }),
      getInstanceId: () => 'inst-1',
      launchPeerRun: () => {},
      stopPeerRun: () => {},
    });
    const offRunCase = h.store.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-coord-off',
        template: 'consult',
        brief: 'coord member off',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
      initialRuns: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp' }],
      instanceId: 'inst-1',
    });
    const offTok = offCoord.issueToken(offRunCase.runs[0].id);
    const offAskRes = await offCoord.handlePeerAsk({
      instanceId: 'inst-1',
      runId: offRunCase.runs[0].id,
      peerToken: offTok,
      to: 'm2',
      question: 'should be disabled',
    });
    assert.equal(offAskRes.ok, false);
    assert.equal(offAskRes.error.code, 'INLINE_PEER_UNSUPPORTED');
    assert.equal(offAskRes.error.reason, 'member_inline_peer_disabled');

    // 4) 单一判定函数直接核验 P2-1b（成员 inlinePeer:true 不可绕过预设 inlinePeer:false）
    assert.deepEqual(
      isInlinePeerEnabledForMember({
        caseRecord: { config: { peerMode: 'inline' } },
        member: { id: 'm1', inlinePeer: true, canAsk: ['m2'] },
        workerPreset: { inlinePeer: false },
        driverCaps: { inlinePeer: true, stop: 'process' },
      }),
      { enabled: false, reason: 'inline_peer_disabled' },
    );

    // 5) 盲审红线：review_loop 独立盲审与 salon_blind 仅注入自身身份，零同伴名册与零直连诱导
    const blindDisp = createCaseDispatcher({
      store: h.store,
      driverRegistry: h.driverRegistry,
      workersState: defaultWorkers,
      peerServerConfig: { port: httpServer.port, instanceId: 'inst-1' },
      instanceId: 'inst-1',
    });
    const blindMembers = [
      { id: 'r1', alias: '审查者甲', workerId: 'worker', canAsk: ['r2'], canHandover: ['author'] },
      { id: 'r2', alias: '秘密同伴乙', workerId: 'worker', canAsk: ['r1'] },
      { id: 'author', alias: '作者', workerId: 'worker' },
    ];
    const rlBlindPrep = blindDisp.prepareRunSpec({
      caseRecord: {
        id: 'case-bb-blind-rl',
        template: 'review_loop',
        title: '盲审',
        brief: '审查改动',
        projectId: 'p1',
        projectRoot: projectDir,
        members: blindMembers,
        config: { peerMode: 'inline', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
      },
      run: { id: 'r-bb-b1', segment: 1, adapter: 'agy-acp', purpose: 'review', access: 'read', input: { phase: 'review' } },
      member: blindMembers[0],
      triggerPost: { kind: 'solicit', payload: { independentReview: true } },
      workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
      driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
      blindReviewActive: true,
    });
    assert.ok(rlBlindPrep.spec.rawPrompt.includes('[成员身份] 你是成员 r1（审查者甲）'));
    assert.equal(rlBlindPrep.spec.rawPrompt.includes('秘密同伴乙'), false);
    assert.equal(rlBlindPrep.spec.rawPrompt.includes('[协作直连]'), false);
    assert.equal(rlBlindPrep.spec.rawPrompt.includes('ask_peer'), false);
    assert.equal(rlBlindPrep.spec.rawPrompt.includes('handover'), false);
    assert.equal(rlBlindPrep.spec.rawPrompt.includes('ovsr-action'), false);
    assert.deepEqual(rlBlindPrep.mcpServers, []);

    assert.equal(
      buildPeerCapabilityHint({
        caseRecord: { members: blindMembers },
        member: blindMembers[0],
        triggerPost: { kind: 'solicit', payload: { independentReview: true } },
        blindReviewActive: false,
        hasInlinePeerMcp: true,
      }),
      '',
      '即使外层未传 blindReviewActive，盲审 solicit 本身也必须阻断同伴名册提示',
    );

    // 6) 回归：Run 落盘真实 execution.inlinePeerActive，且保留预设快照 execution.inlinePeer
    const mixCase = h.store.getCase(mixStart.receipt.caseId, { viewer: 'internal_gather' });
    const mixAgyRun = mixCase.runs.find((r) => r.memberId === 'agy');
    const mixGptRun = mixCase.runs.find((r) => r.memberId === 'gpt');
    assert.equal(mixAgyRun.execution.inlinePeer, true, '预设快照 execution.inlinePeer 应保留');
    assert.equal(mixAgyRun.execution.inlinePeerActive, true, '真实注入 ovsr-peer 时应落盘 inlinePeerActive=true');
    assert.equal(mixGptRun.execution.inlinePeerActive, false, '未支持/未注入 ovsr-peer 时应落盘 inlinePeerActive=false');

    const etStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-endturn-active',
        template: 'consult',
        peerMode: 'end_turn',
        brief: 'end_turn 不应置 inlinePeerActive=true',
        projectPath: projectDir,
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const etCase = h.store.getCase(etStart.receipt.caseId, { viewer: 'internal_gather' });
    const etM1Run = etCase.runs.find((r) => r.memberId === 'm1');
    const etM2Run = etCase.runs.find((r) => r.memberId === 'm2');
    assert.equal(etM1Run.execution.inlinePeer, true, '预设快照 execution.inlinePeer 仍为 true');
    assert.equal(etM1Run.execution.inlinePeerActive, false, 'peerMode=end_turn 时应落盘 inlinePeerActive=false');
    assert.equal(etM2Run.execution.inlinePeerActive, false, 'canAsk=[] 时应落盘 inlinePeerActive=false');

    const rlActiveStart = await h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-bb-blind-active',
        template: 'review_loop',
        peerMode: 'inline',
        brief: 'blind review 不应置 inlinePeerActive=true',
        projectPath: projectDir,
        members: [
          { id: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'rev1', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['rev2'] },
          { id: 'rev2', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['rev1'] },
        ],
      },
    });
    await h.engine.waitForIdle({ timeoutMs: 8000 });
    const rlActiveCase = h.store.getCase(rlActiveStart.receipt.caseId, { viewer: 'internal_gather' });
    for (const r of rlActiveCase.runs) {
      if (r.purpose === 'review') {
        assert.equal(r.execution.inlinePeerActive, false, '独立盲审评审 Run 应落盘 inlinePeerActive=false');
      }
    }
  } finally {
    await httpServer.close();
    await h.cleanup();
    cleanupDir(projectDir);
  }
});

test('23. 回归 B1 TOCTOU 快照冻结 & N2 buildSnapshotForMember 显式覆盖 agy-acp 防护', async () => {
  const projectDir = makeTempDir('ovsr-v4-toctou-');
  let codexProbeEntered;
  const codexProbeReady = new Promise((r) => { codexProbeEntered = r; });
  let releaseCodexProbe;
  let codexProbeGate = new Promise((r) => { releaseCodexProbe = r; });

  const startedAdapters = [];
  const codexCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { adapter: 'codex-gpt' } },
  });
  const agyCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 2,
    slots: { worker: { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high' } },
  });
  let liveState = buildEffectiveWorkerRegistry(codexCfg, { source: 'file' });
  const liveProxy = new Proxy(
    {},
    {
      get(_t, prop) { return Reflect.get(liveState, prop, liveState); },
      has(_t, prop) { return Reflect.has(liveState, prop); },
    },
  );

  const h = makeHarness({
    workersState: liveProxy,
    drivers: [
      {
        ...createMockDriver({
          id: 'codex-gpt',
          onStart: async (spec, ctx, { finish }) => {
            startedAdapters.push({ runId: spec.runId, adapter: spec.adapter, model: spec.executionProfile?.model });
            await ctx.beforeSend({ threadId: `th-${spec.runId}` });
            finish({ status: 'completed', reportText: 'codex ok' });
          },
        }),
        async probe() {
          codexProbeEntered();
          await codexProbeGate;
          return {
            id: 'codex-gpt',
            available: true,
            reason: null,
            warnings: [],
            capabilities: {
              adapter: 'codex-gpt',
              role: 'gpt',
              stop: 'protocol',
              inlinePeer: false,
              resumeSession: true,
              memoryIsolation: 'none',
              supportsImages: false,
              supportsWorktree: true,
              defaultMemoryScope: null,
            },
          };
        },
      },
      createMockDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          startedAdapters.push({ runId: spec.runId, adapter: spec.adapter, model: spec.executionProfile?.model });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'agy ok' });
        },
      }),
      createMockDriver({ id: 'hermes-acp', onStart: async (_s, _c, { finish }) => finish({ status: 'completed', reportText: 'h' }) }),
    ],
  });

  try {
    // 1) B1 TOCTOU：startCase 在 probe await 期间热切换 liveState，单次 start 全程必须锁死入口快照（codex-gpt）
    const startPromise = h.engine.startCase({
      kind: 'dispatch',
      workersState: liveState,
      input: {
        requestId: 'toctou-dispatch-1',
        projectPath: projectDir,
        profile: 'worker',
        purpose: 'research',
        prompt: '快照冻结测试',
      },
    });
    await codexProbeReady;
    // 在 probe 进行中并发热切为 agy-acp（revision 2）
    liveState = buildEffectiveWorkerRegistry(agyCfg, { source: 'file' });
    releaseCodexProbe();

    const started = await startPromise;
    await h.engine.waitForIdle();
    const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(c.runs[0].adapter, 'codex-gpt', '单次 start 落库 run.adapter 必须锁定初始冻结快照');
    assert.equal(c.runs[0].execution.adapter, 'codex-gpt');
    assert.equal(c.runs[0].execution.registryRevision, 1);
    assert.equal(startedAdapters[0].adapter, 'codex-gpt', '异步 launchOneRun 亦须沿用冻结快照而非漂移至 agy-acp');

    // 1b) B1 TOCTOU（consult）：startCase 未显式传 workersState、仅靠 liveProxy 在 probe 期间漂移时，advanceOnCaseStart 亦须锁定入口快照
    liveState = buildEffectiveWorkerRegistry(codexCfg, { source: 'file' });
    let consultProbeEntered;
    const consultProbeReady = new Promise((r) => { consultProbeEntered = r; });
    let releaseConsultProbe;
    const consultProbeGate = new Promise((r) => { releaseConsultProbe = r; });
    codexProbeEntered = consultProbeEntered;
    codexProbeGate = consultProbeGate;
    const consultPromise = h.engine.startCase({
      input: {
        action: 'start',
        requestId: 'toctou-consult-1',
        template: 'consult',
        projectPath: projectDir,
        brief: '多成员快照冻结',
        members: [{ id: 'c1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await consultProbeReady;
    liveState = buildEffectiveWorkerRegistry(agyCfg, { source: 'file' });
    releaseConsultProbe();
    const cStarted = await consultPromise;
    await h.engine.waitForIdle();
    const cConsult = h.store.getCase(cStarted.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(cConsult.runs[0].adapter, 'codex-gpt', 'consult advanceOnCaseStart 预留 Run 必须锁定入口冻结快照');
    assert.equal(cConsult.runs[0].execution.registryRevision, 1);

    // 2) N2：buildSnapshotForMember 在显式 member.adapter='agy-acp' 覆盖已改绑内置槽位时的合法回落与显式拒错
    const hermesReboundState = buildEffectiveWorkerRegistry(
      parseWorkersConfig({
        schemaVersion: 2,
        revision: 3,
        slots: {
          worker: { adapter: 'hermes-acp' },
          'gpt-expert': { adapter: 'hermes-acp' },
        },
      }),
      { source: 'file' },
    );
    const dispatcher = createCaseDispatcher({
      store: h.store,
      driverRegistry: h.driverRegistry,
      instanceId: 'inst-1',
      workersState: hermesReboundState,
    });

    const workerSnap = dispatcher.buildSnapshotForMember({ id: 'm-w', workerId: 'worker', adapter: 'agy-acp', alias: 'm-w' });
    assert.equal(workerSnap.adapter, 'agy-acp');
    assert.equal(workerSnap.model, 'gemini-helium', 'worker 显式覆盖 agy-acp 应回落合法默认 model');
    assert.equal(workerSnap.thoughtLevel, 'high', 'worker 显式覆盖 agy-acp 应回落合法默认 thoughtLevel');
    assert.equal(workerSnap.mode, 'auto');

    // 验证落库不触发 Store parseExecutionSnapshot 崩溃
    const n2Start = await h.engine.startCase({
      workersState: hermesReboundState,
      input: {
        action: 'start',
        requestId: 'n2-override-worker',
        template: 'single',
        brief: 'N2 验证',
        projectPath: projectDir,
        members: [{ id: 'm-w', profile: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read' }],
      },
    });
    await h.engine.waitForIdle();
    const n2Case = h.store.getCase(n2Start.receipt.caseId);
    assert.equal(n2Case.runs[0].execution.model, 'gemini-helium');
    assert.equal(n2Case.runs[0].execution.thoughtLevel, 'high');

    // gpt-expert 无合法默认 agy-acp model/effort -> 明确抛 INVALID_INPUT 而非产出 null 崩溃
    assert.throws(
      () => dispatcher.buildSnapshotForMember({ id: 'm-g', workerId: 'gpt-expert', adapter: 'agy-acp', alias: 'm-g' }),
      (err) => err?.code === ERROR_CODES.INVALID_INPUT && err?.details?.reason === 'agy_snapshot_model_missing',
    );
  } finally {
    releaseCodexProbe?.();
    await h.cleanup();
    cleanupDir(projectDir);
  }
});

test('Batch 1：stopRun 区分 stop_unsupported/handle_missing，且 salon 全轮次（含盲写齐卷第 2 轮与 continue）强制只读', async () => {
  const projectDir = createTempGitRepo();
  const seenAccess = [];
  let releaseExternal = null;
  let releaseNoStopFn = null;

  const tmpDir = makeTempDir('ovsr-b1-engine-');
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = openCaseStore({ dbPath, runsDir, instanceId: 'inst-b1' });
  store.recover({ instanceId: 'inst-b1' });

  const agyDriver = createMockDriver({
    id: 'agy-acp',
    capabilities: { stop: 'process', inlinePeer: true },
    onStart(spec, _ctx, { finish }) {
      seenAccess.push({ memberId: spec.memberId, phase: spec.input?.phase, access: spec.input?.access });
      setTimeout(() => {
        finish({
          status: 'completed',
          reportText: spec.input?.phase === 'salon_blind'
            ? `盲写观点来自 ${spec.memberId}`
            : `回复 ${spec.memberId}\n\n\`\`\`ovsr-action\n{"action":"complete","message":"done"}\n\`\`\``,
        });
      }, 15);
    },
  });
  const codexDriver = {
    id: 'codex-gpt',
    capabilities: {
      adapter: 'codex-gpt',
      role: 'gpt',
      stop: 'external',
      inlinePeer: false,
      resumeSession: true,
      memoryIsolation: 'none',
      supportsImages: false,
      supportsWorktree: true,
      defaultMemoryScope: null,
    },
    async probe() {
      return { id: 'codex-gpt', available: true, reason: null, warnings: [], capabilities: this.capabilities };
    },
    start() {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      releaseExternal = () => resolveDone({ status: 'completed', result: { preview: 'gpt done' } });
      return { done, async dispose() {} };
    },
  };
  const hermesDriver = {
    id: 'hermes-acp',
    capabilities: {
      adapter: 'hermes-acp',
      role: 'hermes',
      stop: 'protocol',
      inlinePeer: true,
      resumeSession: true,
      memoryIsolation: 'session_rules',
      supportsImages: false,
      supportsWorktree: true,
      defaultMemoryScope: 'case',
    },
    async probe() {
      return { id: 'hermes-acp', available: true, reason: null, warnings: [], capabilities: this.capabilities };
    },
    start() {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      releaseNoStopFn = () => resolveDone({ status: 'completed', result: { preview: 'hermes done' } });
      // 有意不提供 handle.stop，验证与 handle_missing 诚实区分
      return { done, async dispose() {} };
    },
  };
  const driverRegistry = createDriverRegistry({ drivers: [agyDriver, codexDriver, hermesDriver] });
  const engine = createCaseEngine({ store, driverRegistry, instanceId: 'inst-b1', runsDir });

  try {
    // 1) codex-gpt (stop: 'external') -> stop_unsupported
    const gptStart = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-b1-stop-gpt',
        template: 'single',
        brief: 'stop external test',
        projectPath: projectDir,
        members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    });
    await waitFor(() => Boolean(releaseExternal), { label: 'codex started' });
    const stopGpt = await engine.stopRun({ runId: gptStart.receipt.runId, reason: 'user_stop' });
    assert.equal(stopGpt.reason, 'stop_unsupported');
    releaseExternal();
    await engine.waitForIdle();

    // 2) hermes-acp (stop: 'protocol') 但句柄缺 stop() -> stop_unsupported
    const workersStateHermes = buildEffectiveWorkerRegistry(
      parseWorkersConfig({
        schemaVersion: 2,
        revision: 1,
        slots: { worker: { adapter: 'hermes-acp' } },
      }),
      { source: 'file' },
    );
    const hStart = await engine.startCase({
      workersState: workersStateHermes,
      input: {
        action: 'start',
        requestId: 'req-b1-stop-hermes-nostop',
        template: 'single',
        brief: 'handle without stop fn',
        projectPath: projectDir,
        members: [{ id: 'h1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
    });
    await waitFor(() => Boolean(releaseNoStopFn), { label: 'hermes started' });
    const stopHermesNoFn = await engine.stopRun({ runId: hStart.receipt.runId, reason: 'user_stop' });
    assert.equal(stopHermesNoFn.reason, 'stop_unsupported');
    releaseNoStopFn();
    await engine.waitForIdle();

    // 3) hermes-acp (stop: 'protocol') 且句柄缺失 -> handle_missing
    const orphanCase = store.startCase({
      input: {
        action: 'start',
        requestId: 'req-b1-stop-missing',
        template: 'single',
        brief: 'handle missing test',
        projectPath: projectDir,
        members: [{ id: 'h2', profile: 'worker', purpose: 'research', access: 'read' }],
      },
      project: { projectId: 'proj-b1', root: projectDir },
      initialRuns: [{ memberId: 'h2', purpose: 'research', access: 'read', adapter: 'hermes-acp' }],
    });
    const stopMissing = await engine.stopRun({ runId: orphanCase.runs[0].id, reason: 'user_stop' });
    assert.equal(stopMissing.reason, 'handle_missing');

    // 4) salon blind_parallel 成员配置 access: 'write'：盲写、齐卷后第 2 轮与 resume/continue 均强制只读
    const salStart = await engine.startCase({
      input: {
        action: 'start',
        requestId: 'req-b1-salon-ro',
        template: 'salon',
        startMode: 'blind_parallel',
        maxRuns: 6,
        brief: 'salon 只读一致性',
        projectPath: projectDir,
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'write' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'write' },
        ],
      },
    });
    await engine.waitForIdle();
    const afterRound2 = store.getCase(salStart.receipt.caseId);
    assert.equal(afterRound2.state, 'waiting');
    assert.equal(afterRound2.reason, 'salon_completed');

    await engine.controlCase({
      input: {
        action: 'resume',
        requestId: 'req-b1-salon-continue-1',
        caseId: salStart.receipt.caseId,
        expectedRevision: afterRound2.revision,
        next: 'continue',
        message: '继续只读发言',
      },
    });
    await engine.waitForIdle();
    const afterFirstResume = store.getCase(salStart.receipt.caseId);
    if (seenAccess.filter((x) => x.phase === 'salon_turn').length < 2) {
      // 首次 resume 若先触发第 2 轮 turnSolicit 补广播并再次落 waiting，再 resume 一次即进入 continue -> salon_turn 分支
      await engine.controlCase({
        input: {
          action: 'resume',
          requestId: 'req-b1-salon-continue-2',
          caseId: salStart.receipt.caseId,
          expectedRevision: afterFirstResume.revision,
          next: 'continue',
          message: '继续只读发言',
        },
      });
      await engine.waitForIdle();
    }

    const blindEntries = seenAccess.filter((x) => x.phase === 'salon_blind');
    const turnEntries = seenAccess.filter((x) => x.phase === 'salon_turn');
    const finalSalon = store.getCase(salStart.receipt.caseId);
    assert.equal(blindEntries.length, 2);
    assert.equal(turnEntries.length, 2, '应覆盖齐卷第 2 轮与 resume/continue 两轮 salon_turn');
    assert.ok([...blindEntries, ...turnEntries].every((x) => x.access === 'read'));
    assert.equal(finalSalon.runs.length, 4);
    assert.ok(finalSalon.runs.every((r) => r.access === 'read'));
  } finally {
    try { releaseExternal?.(); } catch {}
    try { releaseNoStopFn?.(); } catch {}
    try { store.close(); } catch {}
    cleanupDir(tmpDir);
    cleanupDir(projectDir);
  }
});

test('14. Batch 3 P0-5 回归：handlePeerAsk / reserveEndTurnAskPeer / reserveEndTurnHandover / 盲审 solicit 失败回滚零孤儿帖与零 inlineSeq 污染', async () => {
  const { createPeerAskCoordinator, reserveEndTurnAskPeer, reserveEndTurnHandover } = await import('../../src/sidecar/peer.mjs');
  const tmpDir = makeTempDir('ovsr-b3-peer-atomic-');
  const projectDir = makeTempDir('ovsr-b3-peer-proj-');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = openCaseStore({ dbPath: path.join(tmpDir, 'overseer-v4.sqlite'), runsDir, instanceId: 'inst-b3' });
  try {
    // 1) handlePeerAsk：预算不足与 BUSY 回滚不写孤儿 ask 帖且不提前污染 inlineSeq
    const startInline = store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-b3-inline-1',
        template: 'consult',
        peerMode: 'inline',
        maxRuns: 1,
        brief: 'inline ask rollback',
        projectPath: projectDir,
        members: [
          { id: 'alpha', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['beta'] },
          { id: 'beta', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'proj-b3', root: projectDir },
      initialRuns: [],
    });
    const inlineCaseId = startInline.receipt.caseId;
    const initSolicit = store.posts.appendSolicit({
      caseId: inlineCaseId,
      segment: 1,
      toMembers: ['alpha'],
      payload: { phase: 'consult' },
    });
    const parentRun = store.reserveRuns({
      caseId: inlineCaseId,
      segment: 1,
      triggerPostId: initSolicit.id,
      runs: [{ memberId: 'alpha', purpose: 'research', access: 'read', adapter: 'agy-acp' }],
      instanceId: 'inst-b3',
    }).runs[0];
    const launched = [];
    const coord = createPeerAskCoordinator({
      store,
      dispatcher: {
        getWorkerPreset: () => ({ id: 'worker', adapter: 'agy-acp', inlinePeer: true }),
        checkDriverForMember: async () => ({ driverId: 'agy-acp', effective: { stop: 'process', inlinePeer: true } }),
        buildSnapshotForMember: (m, adapter) => ({
          snapshotVersion: 1,
          workerId: m.workerId,
          label: m.alias || m.workerId,
          registryRevision: 0,
          adapter,
          role: 'acp',
          model: 'gemini-helium',
          thoughtLevel: 'high',
        }),
      },
      getInstanceId: () => 'inst-b3',
      launchPeerRun: (item) => {
        launched.push(item);
        const reply = store.settleRun({
          runId: item.run.id,
          instanceId: 'inst-b3',
          status: 'completed',
          replyPost: { fromMember: item.member.id, refPostId: item.triggerPost.id, payload: { text: 'ok' } },
        });
        coord.notifyPeerChildSettled(item.run.id, reply.run, reply.post);
      },
      stopPeerRun: async () => {},
    });
    const token = coord.issueToken(parentRun.id);
    const exhaustedRes = await coord.handlePeerAsk({
      instanceId: 'inst-b3',
      runId: parentRun.id,
      peerToken: token,
      to: 'beta',
      question: '预算不足不应写帖或递增 inlineSeq',
    });
    assert.equal(exhaustedRes.ok, false);
    assert.equal(exhaustedRes.error.code, 'BUDGET_EXHAUSTED');
    assert.equal(exhaustedRes.error.remainingRuns, 0);
    assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' }).length, 0);

    // 补充预算后再次发起应得到 inlineSeq === 1（证明失败未污染内存序号）
    store.refundBudget({ caseId: inlineCaseId, amount: 1 });
    const okRes = await coord.handlePeerAsk({
      instanceId: 'inst-b3',
      runId: parentRun.id,
      peerToken: token,
      to: 'beta',
      question: '首次成功求助',
    });
    assert.equal(okRes.ok, true);
    const askPosts = store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' });
    assert.equal(askPosts.length, 1);
    assert.equal(askPosts[0].payload.inlineSeq, 1);

    // 2) reserveEndTurnAskPeer & reserveEndTurnHandover：模拟 reserveRuns 内 BUSY 回滚，零孤儿帖且重试不报 duplicate_action
    store.refundBudget({ caseId: inlineCaseId, amount: 2 });
    const cCaseWithBudget = store.getCase(inlineCaseId, { viewer: 'internal_gather' });
    const origReserve = store.reserveRuns.bind(store);
    let failOnce = true;
    const flakyStore = {
      ...store,
      reserveRuns: (args) => {
        if (failOnce) {
          failOnce = false;
          // 传入冲突 sessionKey，验证真实 SQLite 单事务回滚效果
          return origReserve({
            ...args,
            runs: args.runs.map((r) => ({ ...r, sessionKey: 'sess-conflict-b3' })),
          });
        }
        return origReserve(args);
      },
    };
    // 先让 parentRun 占住 sess-conflict-b3
    store.applyRunEvent({ runId: parentRun.id, instanceId: 'inst-b3', event: { type: 'reserve_keys', sessionKey: 'sess-conflict-b3' } });
    const askFail = reserveEndTurnAskPeer({
      store: flakyStore,
      dispatcher: null,
      caseRecord: cCaseWithBudget,
      run: parentRun,
      evaluation: { action: { action: 'ask_peer', to: ['beta'], question: '回滚测试' }, currentDepth: 0 },
      instanceId: 'inst-b3',
    });
    assert.equal(askFail.ok, false);
    assert.equal(askFail.code, 'session_key_busy');
    assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' }).filter((p) => p.sourceRunId === parentRun.id).length, 0);

    const askRetry = reserveEndTurnAskPeer({
      store: flakyStore,
      dispatcher: null,
      caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
      run: parentRun,
      evaluation: { action: { action: 'ask_peer', to: ['beta'], question: '重试应成功' }, currentDepth: 0 },
      instanceId: 'inst-b3',
    });
    assert.equal(askRetry.ok, true);

    store.settleRun({
      runId: askRetry.runs[0].id,
      instanceId: 'inst-b3',
      status: 'completed',
      replyPost: { fromMember: 'beta', refPostId: askRetry.askPost.id, payload: { text: 'done' } },
    });
    store.refundBudget({ caseId: inlineCaseId, amount: 0, holdPostId: askRetry.askPost.id, refundHold: true });

    failOnce = true;
    const hoFail = await reserveEndTurnHandover({
      store: flakyStore,
      dispatcher: null,
      caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
      run: parentRun,
      evaluation: { action: { action: 'handover', to: 'beta', nextStep: '交棒回滚' }, currentDepth: 0 },
      instanceId: 'inst-b3',
    });
    assert.equal(hoFail.ok, false);
    assert.equal(hoFail.code, 'session_key_busy');
    assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'handover', { viewer: 'internal_gather' }).length, 0);

    const hoRetry = await reserveEndTurnHandover({
      store: flakyStore,
      dispatcher: null,
      caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
      run: parentRun,
      evaluation: { action: { action: 'handover', to: 'beta', nextStep: '交棒重试应成功' }, currentDepth: 0 },
      instanceId: 'inst-b3',
    });
    assert.equal(hoRetry.ok, true);
    assert.equal(hoRetry.handoverPost.kind, 'handover');
    assert.equal(hoRetry.runs[0].input.handoverPostId, hoRetry.handoverPost.id);

    // 3) 盲审 solicit 在 budget_exhausted 下由 advancer 单事务回滚，无孤儿 solicit、currentQ 不变、blindReviewPending 不粘滞
    const cReview = store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-b3-blind-adv-1',
        template: 'review_loop',
        maxRuns: 1,
        maxReworks: 0,
        brief: 'blind adv rollback',
        projectPath: projectDir,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
      project: { projectId: 'proj-b3', root: projectDir },
      initialRuns: [],
    });
    const waitCalls = [];
    const { createCaseAdvancer } = await import('../../src/sidecar/case-advance.mjs');
    const adv = createCaseAdvancer({
      store,
      dispatcher: {
        resolveAdapterForMember: () => 'agy-acp',
        resolvePreStartExclusiveKeys: () => ({ sessionKey: null, memoryKey: null }),
        buildSnapshotForMember: (m, adapter) => ({
          snapshotVersion: 1,
          workerId: m.workerId,
          label: m.alias || m.workerId,
          registryRevision: 0,
          adapter,
          role: 'acp',
          model: 'gemini-helium',
          thoughtLevel: 'high',
        }),
      },
      getInstanceId: () => 'inst-b3',
      transitionCaseWaiting: (_cr, reason) => waitCalls.push(reason),
      transitionCaseClosed: () => {},
      scheduleLaunchBatch: () => {},
    });
    const advOutcome = adv.advanceAfterRunSettledSync({
      caseRecord: store.getCase(cReview.receipt.caseId, { viewer: 'internal_gather' }),
      settledRun: { id: 'run-i1', segment: 1, status: 'completed', memberId: 'author', input: { phase: 'implement' } },
      settledPost: null,
      triggerPost: null,
      actionEval: null,
    });
    assert.deepEqual(advOutcome, { action: 'waiting', reason: 'budget_exhausted' });
    assert.deepEqual(waitCalls, ['budget_exhausted']);
    const afterAdvBlind = store.getCase(cReview.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(afterAdvBlind.currentQ, null);
    assert.equal(afterAdvBlind.blindReviewPending, false);
    assert.equal(afterAdvBlind.posts.filter((p) => p.kind === 'solicit').length, 0);
  } finally {
    try { store.close(); } catch {}
    cleanupDir(tmpDir);
    cleanupDir(projectDir);
  }
});
