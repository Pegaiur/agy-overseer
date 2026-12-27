// tests/integration/wave4b-write-delivery-retry-e2e.test.ts — Wave 4B 写交付诚实性、返工前版缺失 unavailable、显式 next='retry' 与 MCP 校验端到端集成测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  type CaseStatusSnapshotPort,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createRuntimeLayout, createSignalsStore, probeWorkspace } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { buildFrozenReviewBasis, createWorktreeManager } from '@ovsr/drivers';
import { CaseEngine } from '@ovsr/sidecar';
import {
  InvalidParamsError,
  createMcpServer,
  validateCaseInput,
  validateSubmitWaitInput,
} from '@ovsr/mcp';
import { buildCompactExit } from '../../packages/mcp/src/wait-validate.ts';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'OVSR Test',
      GIT_AUTHOR_EMAIL: 'ovsr@test.local',
      GIT_COMMITTER_NAME: 'OVSR Test',
      GIT_COMMITTER_EMAIL: 'ovsr@test.local',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function initTempEnv(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(root, 'repo');
  const runsDir = path.join(root, 'runs');
  const worktreesDir = path.join(root, 'worktrees');
  const signalsDir = path.join(root, 'signals');
  const dbPath = path.join(root, 'overseer-v4.sqlite');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 1;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const baseCommit = git(repo, ['rev-parse', 'HEAD']);
  return { root, repo, runsDir, worktreesDir, signalsDir, dbPath, baseCommit };
}

function createScriptedDriver(
  id: string,
  handler: (ctx: DriverStartContextPort, callIndex: number) => Promise<DriverRunOutcomePort>,
): DriverPort {
  let calls = 0;
  return {
    id,
    capabilities: { stop: 'protocol' },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      const idx = ++calls;
      await ctx.hooks?.onBound?.({ sessionId: `sess-${id}-${idx}` });
      await ctx.hooks?.onBeforeSend?.({ binding: { sessionId: `sess-${id}-${idx}` } });
      await ctx.hooks?.onStarted?.({ activityText: `${id} 启动中` });
      return {
        runId: ctx.runId,
        capabilities: { stop: 'protocol' },
        endTurnReceived: true,
        async stop() {
          return {
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          };
        },
        async wait() {
          return await handler(ctx, idx);
        },
      };
    },
  };
}

function makeRegistry(adapters: readonly DriverPort[]): DriverRegistryPort {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  return {
    hasAdapter: (id) => byId.has(id),
    getAdapter: (id) => {
      const found = byId.get(id);
      if (!found) throw new ContractError(ERROR_CODES.NOT_FOUND, `missing adapter ${id}`);
      return found;
    },
    disposeAll: async () => {},
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitUntil 超时未满足预期状态');
}

test('E2E #1：single worktree 零变更落 write_delivery_unverified → 拒收普通 continue → resume(next="retry", extraRuns:1) 复挂原树并闭案', async () => {
  const env = initTempEnv('ovsr-w4b-single-wt-');
  const store = await openStore(env.dbPath);
  try {
    const signals = createSignalsStore(env.signalsDir);
    const worktreeManager = createWorktreeManager({
      baseTempDir: env.worktreesDir,
      runsDir: env.runsDir,
    });
    const observedWorktreePaths: string[] = [];
    const driver = createScriptedDriver('agy-acp', async (ctx, idx) => {
      assert.ok(ctx.worktree?.worktreePath, '写轮必须挂载隔离 worktree');
      observedWorktreePaths.push(ctx.worktree.worktreePath);
      if (idx === 1) {
        // 第 1 次不修改任何文件但正常完卷
        return {
          status: 'completed',
          reason: 'end_turn',
          endTurnReceived: true,
          reportText: '已完成检查，但暂未改动代码。',
        };
      }
      // 第 2 次（next='retry'）在原工作树写入实质变更
      fs.writeFileSync(path.join(ctx.worktree.worktreePath, 'app.ts'), 'export const version = 2;\n', 'utf8');
      return {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        reportText: '已在原工作树更新 app.ts 为 version = 2。',
      };
    });
    const drivers = makeRegistry([driver]);
    const engine = new CaseEngine({
      instanceId: 'inst-w4b-1',
      store,
      drivers,
      signals,
      runsDir: env.runsDir,
      worktreesDir: env.worktreesDir,
      worktreeManager,
    });

    const createdWt = await worktreeManager.createWorktree({ repoCwd: env.repo, nameHint: 'w4b-s1' });
    const started = engine.startSingleCase(
      {
        requestId: 'req-w4b-single-1',
        instanceId: 'inst-w4b-1',
        projectId: 'proj-w4b',
        projectRoot: env.repo,
        frozenCwd: createdWt.worktreeCwd,
        workspace: {
          cwd: createdWt.worktreeCwd,
          checkoutRoot: createdWt.checkoutRoot,
          checkoutKey: createdWt.checkoutKey,
          repoKey: createdWt.repoKey,
          cwdRel: createdWt.cwdRel,
          gitState: 'git',
        },
        workspaceKind: 'worktree',
        baseCommit: createdWt.baseline.commitRef,
        workspaceLifecycleExtra: {
          worktreePath: createdWt.worktreePath,
          worktreeCwd: createdWt.worktreeCwd,
          cwdRel: createdWt.cwdRel,
          sourceCheckoutRoot: env.repo,
        },
        title: '单发写交付诚实性',
        brief: '将 app.ts 的 version 升为 2',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: '{"op":"single-w4b-1"}',
        maxRuns: 1,
      },
      {
        cwd: createdWt.worktreeCwd,
        cwdRel: createdWt.cwdRel,
        checkoutKey: createdWt.checkoutKey,
        ephemeralTriState: 'unspecified',
        worktree: { ...createdWt, sourceCheckoutRoot: env.repo },
      },
    );

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const cWait = store.queryCaseStatus(started.caseId)!;
    assert.equal(cWait.state, 'waiting');
    assert.equal(cWait.reason, 'write_delivery_unverified');
    assert.equal(cWait.currentV, 0, '未核实写交付不得推进 currentV');
    assert.equal(cWait.exit?.class, 'needs_ruling');
    assert.equal(cWait.exit?.reason, 'write_delivery_unverified');
    assert.equal(cWait.exit?.anchor.deliveryPostId, undefined);
    assert.deepEqual([...(cWait.exit?.suggestedActions ?? [])], ['resume:retry', 'close']);

    const r1 = store.queryRunDetail(started.runId, 'internal_gather')!;
    assert.equal(r1.status, 'completed');
    assert.deepEqual(r1.result?.['deliveryAssessment'], {
      effective: false,
      reason: 'write_delivery_unverified',
      reviewBasisKind: 'frozen',
      hasChanges: false,
      hasReport: true,
    });

    // 省略 next 或传 next='continue' 必须被拒收，绝不获写权
    assert.throws(
      () =>
        engine.resumeCase({
          requestId: 'req-w4b-bad-cont',
          caseId: started.caseId,
          expectedRevision: cWait.revision,
          next: 'continue',
          extraRuns: 1,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    // 显式 next='retry' + extraRuns:1 复挂原树并成功闭案
    const resumed = engine.resumeCase({
      requestId: 'req-w4b-retry-1',
      caseId: started.caseId,
      expectedRevision: cWait.revision,
      next: 'retry',
      extraRuns: 1,
      message: '请实际落盘修改 app.ts',
    });
    assert.equal(resumed.next, 'retry');
    assert.equal(resumed.plan.kind, 'retry');
    assert.equal(resumed.plan.writesWorkspace, true);

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'closed');
    const cClosed = store.queryCaseStatus(started.caseId)!;
    assert.equal(cClosed.state, 'closed');
    assert.equal(cClosed.reason, 'single_completed');
    assert.ok(cClosed.currentV > 0, '实质修改后应推进 currentV');
    assert.equal(observedWorktreePaths.length, 2);
    assert.equal(observedWorktreePaths[1], observedWorktreePaths[0], 'retry 必须复挂原写工作树');
  } finally {
    store.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('E2E #2：single direct 写类拒收落 write_delivery_unverified，普通命令拒收不误伤，failed/empty_output 保持原终态', async () => {
  const env = initTempEnv('ovsr-w4b-direct-');
  const store = await openStore(env.dbPath);
  try {
    const signals = createSignalsStore(env.signalsDir);
    const ws = await probeWorkspace(env.repo);
    const outcomes: DriverRunOutcomePort[] = [
      // Run 1: direct 写类拒收 -> write_delivery_unverified
      {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        reportText: '写操作权限被拒，未落盘。',
        result: { interaction: { consecutiveDenied: 1, totalDenied: 1, writeDenied: 1, lastDeniedTool: 'write_file' } },
      },
      // Run 2: direct 仅命令拒收（writeDenied: 0）-> 正常 single_completed
      {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        reportText: '已完成修改（命令审批被拒但文件已修改）。',
        result: { interaction: { consecutiveDenied: 1, totalDenied: 2, writeDenied: 0, lastDeniedTool: 'run_command' } },
      },
      // Run 3: 空正文 deferredEmptyOutputCheck -> 必须保持 failed/empty_output
      {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        deferredEmptyOutputCheck: true,
        reportText: '   ',
      },
    ];
    let idx = 0;
    const driver = createScriptedDriver('codex-gpt', async () => outcomes[idx++]!);
    const engine = new CaseEngine({
      instanceId: 'inst-w4b-2',
      store,
      drivers: makeRegistry([driver]),
      signals,
      runsDir: env.runsDir,
    });

    const startDirect = (reqId: string) =>
      engine.startSingleCase(
        {
          requestId: reqId,
          instanceId: 'inst-w4b-2',
          projectId: 'proj-direct',
          projectRoot: env.repo,
          frozenCwd: ws.cwd,
          workspace: ws,
          workspaceKind: 'direct',
          title: reqId,
          brief: '修改代码',
          adapter: 'codex-gpt',
          purpose: 'implement',
          access: 'write',
          canonicalIntent: JSON.stringify({ reqId }),
          maxRuns: 2,
        },
        { cwd: ws.cwd, cwdRel: ws.cwdRel, checkoutKey: ws.checkoutKey, ephemeralTriState: 'ephemeral' },
      );

    // Case 1: writeDenied > 0 -> waiting / write_delivery_unverified（随后闭案释放 direct 工作区归属）
    const s1 = startDirect('req-d1');
    await waitUntil(() => store.queryCaseStatus(s1.caseId)?.state === 'waiting');
    const c1 = store.queryCaseStatus(s1.caseId)!;
    assert.equal(c1.reason, 'write_delivery_unverified');
    engine.closeCase({
      requestId: 'req-d1-close',
      caseId: s1.caseId,
      expectedRevision: c1.revision,
      reason: 'manual_close',
    });

    // Case 2: writeDenied === 0 -> 正常闭案
    const s2 = startDirect('req-d2');
    await waitUntil(() => store.queryCaseStatus(s2.caseId)?.state === 'closed');
    assert.equal(store.queryCaseStatus(s2.caseId)?.reason, 'single_completed');

    // Case 3: failed/empty_output 绝不升格为 completed 或 write_delivery_unverified
    const s3 = startDirect('req-d3');
    await waitUntil(() => store.queryCaseStatus(s3.caseId)?.state === 'waiting');
    const r3 = store.queryRunStatus(s3.runId)!;
    assert.equal(r3.status, 'failed');
    assert.equal(r3.reason, 'empty_output');
    assert.equal(store.queryCaseStatus(s3.caseId)?.reason, 'run_failed');
  } finally {
    store.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('E2E #3：review_loop 首轮 implement 零变更阻断盲审 → resume(next="retry") 无 currentV 恢复并进入盲审', async () => {
  const env = initTempEnv('ovsr-w4b-rl-');
  const store = await openStore(env.dbPath);
  try {
    const signals = createSignalsStore(env.signalsDir);
    const worktreeManager = createWorktreeManager({
      baseTempDir: env.worktreesDir,
      runsDir: env.runsDir,
    });
    let authorCalls = 0;
    let reviewerCalls = 0;
    const agyDriver = createScriptedDriver('agy-acp', async (ctx) => {
      authorCalls += 1;
      if (authorCalls === 1) {
        return {
          status: 'completed',
          reason: 'end_turn',
          endTurnReceived: true,
          reportText: '首轮未落盘改动。',
        };
      }
      assert.ok(ctx.worktree?.worktreePath);
      fs.writeFileSync(path.join(ctx.worktree.worktreePath, 'app.ts'), 'export const version = 3;\n', 'utf8');
      return {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        reportText: '已在重试轮完成修改。',
      };
    });
    const codexDriver = createScriptedDriver('codex-gpt', async () => {
      reviewerCalls += 1;
      return {
        status: 'completed',
        reason: 'end_turn',
        endTurnReceived: true,
        reportText: '评审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      };
    });
    const engine = new CaseEngine({
      instanceId: 'inst-w4b-3',
      store,
      drivers: makeRegistry([agyDriver, codexDriver]),
      signals,
      runsDir: env.runsDir,
      worktreesDir: env.worktreesDir,
      worktreeManager,
    });

    const createdWt = await worktreeManager.createWorktree({ repoCwd: env.repo, nameHint: 'w4b-rl' });
    const started = engine.startMultiMemberCase(
      {
        requestId: 'req-w4b-rl-start',
        instanceId: 'inst-w4b-3',
        projectId: 'proj-rl',
        projectRoot: env.repo,
        frozenCwd: createdWt.worktreeCwd,
        workspace: {
          cwd: createdWt.worktreeCwd,
          checkoutRoot: createdWt.checkoutRoot,
          checkoutKey: createdWt.checkoutKey,
          repoKey: createdWt.repoKey,
          cwdRel: createdWt.cwdRel,
          gitState: 'git',
        },
        workspaceKind: 'worktree',
        baseCommit: createdWt.baseline.commitRef,
        workspaceLifecycleExtra: {
          worktreePath: createdWt.worktreePath,
          worktreeCwd: createdWt.worktreeCwd,
          cwdRel: createdWt.cwdRel,
          sourceCheckoutRoot: env.repo,
        },
        planInput: {
          template: 'review_loop',
          protocolVersion: PROTOCOL_VERSION,
          brief: '更新 version 为 3 并评审',
          maxRuns: 6,
          maxReworks: 1,
          members: [
            { id: 'author', role: 'author', workerId: 'agy-acp' },
            { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
          ],
        },
      },
      { ...createdWt, sourceCheckoutRoot: env.repo },
    );

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const cWait = store.queryCaseStatus(started.caseId)!;
    assert.equal(cWait.reason, 'write_delivery_unverified');
    assert.equal(cWait.currentV, 0);
    assert.equal(reviewerCalls, 0, '首轮零变更严禁进入盲审');
    assert.equal(cWait.exit?.anchor.stage, 'implement');
    assert.equal(cWait.exit?.anchor.cycle, 0);
    assert.equal(cWait.exit?.anchor.deliveryPostId, undefined);
    assert.deepEqual([...(cWait.exit?.suggestedActions ?? [])], ['resume:retry', 'close']);

    // 显式 next='retry' 在无 currentV 下恢复首轮 implement 并最终通过盲审
    const resumed = engine.resumeCase({
      requestId: 'req-w4b-rl-retry',
      caseId: started.caseId,
      expectedRevision: cWait.revision,
      next: 'retry',
      message: '请实际修改 app.ts 后重新交付',
    });
    assert.equal(resumed.plan.stage, 'implement');
    assert.equal(resumed.plan.cycle, 0);
    assert.equal(resumed.plan.writesWorkspace, true);

    await waitUntil(
      () =>
        store.queryCaseStatus(started.caseId)?.state === 'waiting' &&
        store.queryCaseStatus(started.caseId)?.segment === 2,
    );
    const cApproved = store.queryCaseStatus(started.caseId)!;
    assert.equal(reviewerCalls, 1, '重试产出实质变更后应正常进入盲审');
    assert.ok(cApproved.currentV > 0);
    assert.equal(cApproved.reason, 'review_approved');
  } finally {
    store.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('E2E #4：返工前版交付缺失 → buildFrozenReviewBasis 返回 unavailable(previous_delivery_missing) 阻断 Fail-Open', async () => {
  const env = initTempEnv('ovsr-w4b-prev-missing-');
  try {
    const worktreeManager = createWorktreeManager({
      baseTempDir: env.worktreesDir,
      runsDir: env.runsDir,
    });
    const createdWt = await worktreeManager.createWorktree({ repoCwd: env.repo, nameHint: 'w4b-prev' });
    fs.writeFileSync(path.join(createdWt.worktreePath, 'app.ts'), 'export const version = 9;\n', 'utf8');

    // 1. 纯函数级直接断言
    const directBasis = buildFrozenReviewBasis({
      filesPath: path.join(env.runsDir, 'f.json'),
      diffPath: path.join(env.runsDir, 'd.patch'),
      manifest: { changed: ['app.ts'], added: [], deleted: [], outOfScope: [], addedFiles: [] },
      previousDelivery: null,
      requirePreviousDelivery: true,
    });
    assert.deepEqual(directBasis, { kind: 'unavailable', reason: 'previous_delivery_missing' });

    // 2. WorktreeManager.freezeDelivery 链路贯通断言
    const frozen = await worktreeManager.freezeDelivery({
      runId: 'run-rw-missing-prev',
      worktreePath: createdWt.worktreePath,
      baselineCommit: createdWt.baseline.commitRef!,
      cwdRel: createdWt.cwdRel,
      runsDir: env.runsDir,
      reportText: '返工已修改',
      previousDelivery: null,
      requirePreviousDelivery: true,
    });
    assert.deepEqual(frozen.reviewBasis, {
      kind: 'unavailable',
      reason: 'previous_delivery_missing',
    });

    // 3. 首次交付（requirePreviousDelivery=false）不受影响，仍正常返回 frozen
    const firstFrozen = await worktreeManager.freezeDelivery({
      runId: 'run-first-ok',
      worktreePath: createdWt.worktreePath,
      baselineCommit: createdWt.baseline.commitRef!,
      cwdRel: createdWt.cwdRel,
      runsDir: env.runsDir,
      reportText: '首次交付',
      previousDelivery: null,
      requirePreviousDelivery: false,
    });
    assert.equal(firstFrozen.reviewBasis.kind, 'frozen');
    if (firstFrozen.reviewBasis.kind === 'frozen') {
      assert.equal(firstFrozen.reviewBasis.hasChanges, true);
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('E2E #5：MCP validation / submit_wait / wait-validate / tools/list 放行 next="retry" 与 resume:retry 并拒绝非法 next', async () => {
  // 1. overseer_case(resume) 与 overseer_submit_wait(resume) 放行 next='retry'
  const validCase = validateCaseInput({
    action: 'resume',
    requestId: 'req-mcp-retry-1',
    caseId: 'case-1',
    expectedRevision: 2,
    next: 'retry',
    extraRuns: 1,
  });
  assert.equal(validCase['next'], 'retry');

  const validSw = validateSubmitWaitInput({
    action: 'resume',
    requestId: 'req-mcp-retry-2',
    caseId: 'case-1',
    expectedRevision: 2,
    next: 'retry',
  });
  assert.equal(validSw.op, 'case');
  assert.equal(validSw.payload['next'], 'retry');

  // 2. 非法 next 必须抛出 InvalidParamsError
  assert.throws(
    () =>
      validateCaseInput({
        action: 'resume',
        requestId: 'req-mcp-bad',
        caseId: 'case-1',
        expectedRevision: 2,
        next: 'force_write',
      }),
    InvalidParamsError,
  );

  // 3. buildCompactExit 保留 resume:retry 且保持裸 retry -> resume 独立语义
  const compactRetry = buildCompactExit(
    {
      caseId: 'case-1',
      template: 'single',
      projectId: 'p1',
      projectRoot: '/repo',
      title: 't',
      state: 'waiting',
      reason: 'write_delivery_unverified',
      revision: 2,
      segment: 1,
      remainingRuns: 0,
      currentV: 0,
      currentQ: 0,
      activeRunCount: 0,
      unresolvedRunIds: [],
      exit: {
        class: 'needs_ruling',
        reason: 'write_delivery_unverified',
        anchor: { stage: 'single', sourceRunId: 'run-1' },
        segment: 1,
        revision: 2,
        activeRunCount: 0,
        unresolvedRunIds: [],
        suggestedActions: ['resume:retry', 'close'],
      },
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
      closedAt: null,
    } as CaseStatusSnapshotPort,
    'case-1.s1',
  );
  assert.deepEqual(compactRetry?.suggestedActions, ['resume:retry', 'close']);

  // 4. 真实 MCP tools/list 包含 retry 枚举
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4b-mcp-'));
  try {
    const layout = createRuntimeLayout({ profile: 'next', rootDir: process.cwd(), pluginDataDir: tmpDir });
    const mcp = createMcpServer({ layout });
    const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const tools = ((res?.result as { tools?: Array<{ name: string; inputSchema: { oneOf?: Array<Record<string, unknown>> } }> })?.tools ?? []);
    const caseTool = tools.find((t) => t.name === 'overseer_case')!;
    const resumeBranch = (caseTool.inputSchema.oneOf ?? []).find(
      (b) => (b['properties'] as Record<string, Record<string, unknown>>)?.['action']?.['const'] === 'resume',
    ) as { properties: Record<string, Record<string, unknown>> };
    assert.ok((resumeBranch.properties['next']?.['enum'] as string[]).includes('retry'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
