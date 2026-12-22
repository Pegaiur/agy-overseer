// tests/integration/case/codex-session-reset.test.mjs — 回归测试：
// 验证 codex-gpt 预留阶段不提前写入 resumedFromRunId，指纹变化冷启彻底断链（清空 pendingThreadId/resumedFromRunId），
// 且冷启因回复预算未展示的旧答卷不会在下一轮 delta 续聊中被误判为本链自产/已读而永久漏发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { buildEffectiveWorkerRegistry } from '../../../src/shared/workers.mjs';
import { resolveCodexReserveTarget } from '../../../src/sidecar/session-reuse.mjs';
import { createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const REAL_CONTEXT_BUILDER = Object.freeze({ prepareCaseContext, wrapSourceContextSections });

function makeDirectProject(rootDir) {
  const projDir = path.join(rootDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  return {
    project: { projectId: 'proj', root: projDir },
    workspace: { cwd: projDir, checkoutRoot: projDir, cwdRel: '', checkoutKey: `dir:${projDir}`, gitState: 'none' },
  };
}

function makeWorkersState(effort) {
  return buildEffectiveWorkerRegistry(
    {
      schemaVersion: 2,
      slots: {
        'gpt-expert': { adapter: 'codex-gpt', model: 'gpt-5.4', effort },
      },
    },
    { source: 'file', revision: effort === 'high' ? 1 : 2 },
  );
}

function wrapRealCodexDriver(handler) {
  const raw = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => handler(),
  });
  const caps = { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false };
  return {
    id: 'codex-gpt',
    capabilities: caps,
    probe: async () => ({ available: true, capabilities: caps }),
    start: (spec, ctx) => raw.start(spec, ctx),
    reconcileRun: (p) => raw.reconcileRun(p),
  };
}

test('1. resolveCodexReserveTarget 预留阶段不写 resumedFromRunId，reserve_keys 冷启重置清空残留链关联', (t) => {
  const caseRecord = {
    id: 'case-res-1',
    template: 'salon',
    members: [{ id: 'g1', adapter: 'codex-gpt', access: 'read' }],
    runs: [{
      id: 'run-prev-1',
      memberId: 'g1',
      adapter: 'codex-gpt',
      status: 'completed',
      releasedAt: 1000,
      createdAt: 100,
      binding: { sessionMode: 'persistent', threadId: 'thr-1', turnId: 'turn-1' },
      input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } },
    }],
  };
  const reserve = resolveCodexReserveTarget({
    caseRecord,
    member: caseRecord.members[0],
    run: { adapter: 'codex-gpt', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } },
  });
  assert.equal(reserve.handled, true);
  assert.equal(reserve.pendingThreadId, 'thr-1');
  assert.deepEqual(reserve.binding, { sessionMode: 'persistent', pendingThreadId: 'thr-1' });
  assert.equal(Object.hasOwn(reserve.binding, 'resumedFromRunId'), false);

  // Store 层：即便历史/外部写入了残留 resumedFromRunId + pendingThreadId，冷启重置 reserve_keys 须一并清除
  const sh = createStoreHarness(t, { instanceId: 'inst-clr-1' });
  const projDir = path.join(sh.rootDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const started = sh.store.startCase({
    requestId: 'rq-clr-start',
    actor: { kind: 'root', id: 'root-1' },
    project: { projectId: 'proj', root: projDir },
    workspace: { cwd: projDir, checkoutRoot: projDir, cwdRel: '', checkoutKey: `dir:${projDir}`, gitState: 'none' },
    input: {
      action: 'start',
      requestId: 'rq-clr-start',
      template: 'consult',
      brief: 'clear stale chain test',
      maxRuns: 4,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    initialTriggerPost: { kind: 'solicit', fromMember: null, toMembers: ['g1'], payload: { independentReview: false, phase: 'consult' } },
    initialRuns: [{
      memberId: 'g1',
      purpose: 'research',
      access: 'read',
      adapter: 'codex-gpt',
      binding: { sessionMode: 'persistent', pendingThreadId: 'thr-stale', resumedFromRunId: 'run-old-chain' },
      input: { phase: 'consult', turnContext: { stage: 'consult' } },
    }],
  });
  const runId = started.runs[0].id;
  const updated = sh.store.applyRunEvent({
    runId,
    instanceId: 'inst-clr-1',
    event: {
      type: 'reserve_keys',
      binding: { sessionMode: 'persistent', sessionResetReason: 'fingerprint_changed' },
    },
  });
  assert.equal(updated.binding.sessionResetReason, 'fingerprint_changed');
  assert.equal(updated.binding.pendingThreadId, undefined);
  assert.equal(updated.binding.resumedFromRunId, undefined);
});

test('2. 三席顺序研讨热改推理档位触发指纹冷启：断链后下一轮 delta 不得漏发未读旧答卷', async (t) => {
  const threads = new Map();
  let tidSeq = 0;
  let turnSeq = 0;
  const g1Prompts = [];
  let g1TurnCount = 0;
  let g2TurnCount = 0;
  let g3TurnCount = 0;
  const G1_OLD_MARKER = 'G1_OLD_REPLY_MARKER_R1';

  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    return createCodexRpcMock({
      initialize: {},
      'project/list': { data: [] },
      'thread/name/set': {},
      'thread/start': (p) => {
        tidSeq += 1;
        activeTid = `thr-r3-${tidSeq}`;
        threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, ephemeral: p.ephemeral } };
      },
      'thread/resume': (p) => {
        activeTid = p.threadId;
        if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, status: 'idle' } };
      },
      'thread/read': (p) => ({
        thread: {
          id: p.threadId,
          status: 'idle',
          turns: (threads.get(p.threadId)?.turns || []).map((x) => ({
            id: x.id,
            status: 'completed',
            items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }],
          })),
        },
      }),
      'turn/start': (p, io) => {
        turnSeq += 1;
        const turnId = `turn-r3-${turnSeq}`;
        const promptText = p.input.map((b) => b.text || '').join('\n');
        let reply = 'ok';
        if (promptText.includes('成员 g1')) {
          g1TurnCount += 1;
          g1Prompts.push({ turn: g1TurnCount, threadId: activeTid, promptText });
          reply = g1TurnCount === 1
            ? G1_OLD_MARKER
            : (g1TurnCount === 2
                ? 'g1-r2-short\n```ovsr-action\n{"action":"ask_human","question":"check_r2"}\n```'
                : 'g1-r3-done\n```ovsr-action\n{"action":"ask_human","question":"done"}\n```');
        } else if (promptText.includes('成员 g2')) {
          g2TurnCount += 1;
          reply = g2TurnCount === 1
            ? `${'B'.repeat(13_000)}\n\`\`\`ovsr-action\n{"action":"ask_human","question":"hot_reload_effort"}\n\`\`\``
            : 'g2-r2-short';
        } else if (promptText.includes('成员 g3')) {
          g3TurnCount += 1;
          reply = g3TurnCount === 1 ? 'C'.repeat(13_000) : 'g3-r2-short';
        }
        threads.get(activeTid).turns.push({ id: turnId, text: reply });
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: [{ id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }],
            },
          });
        });
        return { turn: { id: turnId } };
      },
    });
  });

  const sh = createStoreHarness(t, { instanceId: 'inst-r3-1' });
  const h1 = createEngineHarness(t, {
    storeHarness: sh,
    drivers: [driver],
    contextBuilder: REAL_CONTEXT_BUILDER,
    workersState: makeWorkersState('high'),
  });
  const { project, workspace } = makeDirectProject(sh.rootDir);

  const started = await h1.startCase({
    input: {
      action: 'start',
      requestId: 'req-r3-start',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      brief: 'R3 指纹冷启断链验证',
      maxRuns: 10,
      maxRounds: 8,
      members: ['g1', 'g2', 'g3'].map((id) => ({
        id,
        workerId: 'gpt-expert',
        role: 'peer',
        purpose: 'research',
        access: 'read',
      })),
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h1.assertIdle();
  let c = sh.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.state, 'waiting');
  assert.equal(g1TurnCount, 1);
  assert.equal(g2TurnCount, 1);
  assert.equal(g3TurnCount, 0);

  // 热切换推理档位为 xhigh（新建 Engine 复用同一 SQLite Store）；先跑 g3，让 salon 正常自动推进到带 prevReplyPostId=g3 的 g1 第 2 轮
  const h2 = createEngineHarness(t, {
    storeHarness: sh,
    drivers: [driver],
    contextBuilder: REAL_CONTEXT_BUILDER,
    workersState: makeWorkersState('xhigh'),
  });
  sh.clock.advance(10);
  await h2.resume({
    requestId: 'req-r3-g3-r1',
    caseId: c.id,
    expectedRevision: c.revision,
    next: 'continue',
    targetMembers: ['g3'],
    message: '继续 g3（随后自动推进至 g1 第 2 轮）',
  });
  await h2.assertIdle();
  assert.equal(g3TurnCount, 1);
  assert.equal(g1TurnCount, 2);
  c = sh.store.getCase(c.id, { viewer: 'internal_gather' });
  const g1Runs = c.runs.filter((r) => r.memberId === 'g1').sort((a, b) => a.createdAt - b.createdAt);
  assert.equal(g1Runs.length, 2);
  const [g1R1, g1R2] = g1Runs;
  assert.equal(g1R2.binding.sessionResetReason, 'fingerprint_changed');
  assert.equal(g1R2.binding.contextMode, 'full');
  assert.equal(g1R2.binding.resumedFromRunId, undefined, '冷启新链严禁残留 resumedFromRunId');
  assert.notEqual(g1R2.binding.threadId, g1R1.binding.threadId);
  assert.equal(g1Prompts[1].promptText.includes(G1_OLD_MARKER), false, '第 2 轮因总回复预算未包含旧答卷');

  // 第 2 轮完成后继续第 3 轮：g1 仅续聊新线程 g1R2，不得把未曾展示过的旧答卷 G1_OLD_MARKER 误判为本链已读并过滤
  sh.clock.advance(10);
  await h2.resume({
    requestId: 'req-r3-g1-r3',
    caseId: c.id,
    expectedRevision: c.revision,
    next: 'continue',
    targetMembers: ['g1'],
    message: '进入第 3 轮（验证旧答卷未被误过滤）',
  });
  await h2.assertIdle();
  c = sh.store.getCase(c.id, { viewer: 'internal_gather' });
  const g1RunsAfter = c.runs.filter((r) => r.memberId === 'g1').sort((a, b) => a.createdAt - b.createdAt);
  assert.equal(g1RunsAfter.length, 3);
  const g1R3 = g1RunsAfter[2];
  assert.equal(g1R3.binding.resumedFromRunId, g1R2.id);
  assert.equal(g1R3.binding.threadId, g1R2.binding.threadId);
  assert.equal(g1R3.binding.contextMode, 'delta');
  assert.equal(
    g1Prompts[2].promptText.includes(G1_OLD_MARKER),
    true,
    '断链冷启后下一轮 delta 必须保留未被新链阅读过的旧答卷',
  );
});
