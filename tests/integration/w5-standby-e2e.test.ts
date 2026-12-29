// tests/integration/w5-standby-e2e.test.ts — W5 正交只读待命查询席 Fail-Closed 与 AGY 全生命周期 E2E 测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  STANDBY_CHECKOUT_VERIFY_HINT,
  SidecarService,
  WorkersConfigLoader,
} from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function createScriptedAgyRegistry() {
  const agyContexts: DriverStartContextPort[] = [];
  const agyQueue: Array<(ctx: DriverStartContextPort) => {
    readonly status: 'completed' | 'failed';
    readonly reportText?: string;
    readonly acpSessionId?: string;
    readonly reason?: string;
  }> = [];

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: {
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        agyContexts.push(ctx);
        if (ctx.sessionDir) {
          fs.mkdirSync(ctx.sessionDir, { recursive: true });
          fs.writeFileSync(path.join(ctx.sessionDir, 'state.txt'), ctx.runId, 'utf8');
        }
        const nextFn = agyQueue.shift();
        const res = nextFn
          ? nextFn(ctx)
          : { status: 'completed' as const, reportText: 'AGY_DEFAULT_OK', acpSessionId: `acp-${ctx.runId}` };
        const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.runId}`;
        const binding = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: sid,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        ctrl.settle({
          status: res.status,
          reason: res.reason,
          reportText: res.reportText,
          endTurnReceived: res.status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );
  registry.registerAdapter(
    createFakeDriver({
      id: 'codex-gpt',
      capabilities: {
        stop: 'external',
        inlinePeer: false,
        resumeSession: true,
        supportsImages: false,
        supportsWorktree: true,
      },
    }),
  );
  registry.registerAdapter(
    createFakeDriver({
      id: 'hermes-acp',
      capabilities: {
        stop: 'protocol',
        inlinePeer: true,
        resumeSession: true,
        memoryIsolation: 'session_rules',
        defaultMemoryScope: 'case',
      },
    }),
  );

  return { registry, agyContexts, agyQueue };
}

test('W5-E1：越权 standby 入参（写/worktree/多成员/非 single/hermes 槽位/ephemeral:true）严格 Fail-Closed 且零副作用', async () => {
  const dir = makeTempDir('ovsr-w5-e1-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      version: 1,
      workers: {
        'hermes-slot': { adapter: 'hermes-acp', description: 'hermes readonly' },
      },
    }),
    'utf8',
  );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const { registry } = createScriptedAgyRegistry();
  const engine = new CaseEngine({ instanceId: 'sc-w5-e1', store, drivers: registry, signals, runsDir, worktreesDir });
  const workersLoader = new WorkersConfigLoader(workersPath);
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    const forbiddenCalls: Array<{ op: 'dispatch' | 'case'; input: Record<string, unknown>; label: string }> = [
      {
        label: 'dispatch purpose=implement',
        op: 'dispatch',
        input: { requestId: 'r-w5-1', adapter: 'agy-acp', purpose: 'implement', retention: 'standby', brief: 'write', projectPath: repoDir },
      },
      {
        label: 'dispatch workerId=worker 默认 implement 写',
        op: 'dispatch',
        input: { requestId: 'r-w5-2', workerId: 'worker', retention: 'standby', brief: 'write via worker', projectPath: repoDir },
      },
      {
        label: 'dispatch worktree',
        op: 'dispatch',
        input: { requestId: 'r-w5-3', adapter: 'agy-acp', purpose: 'research', retention: 'standby', workspace: { mode: 'worktree' }, brief: 'wt', projectPath: repoDir },
      },
      {
        label: 'dispatch hermes-acp 直连',
        op: 'dispatch',
        input: { requestId: 'r-w5-4', adapter: 'hermes-acp', purpose: 'research', retention: 'standby', brief: 'hermes', projectPath: repoDir },
      },
      {
        label: 'dispatch workers.json 自定义 hermes 槽位',
        op: 'dispatch',
        input: { requestId: 'r-w5-5', workerId: 'hermes-slot', purpose: 'research', retention: 'standby', brief: 'hermes slot', projectPath: repoDir },
      },
      {
        label: 'dispatch codex ephemeral=true',
        op: 'dispatch',
        input: { requestId: 'r-w5-6', adapter: 'codex-gpt', purpose: 'research', retention: 'standby', ephemeral: true, brief: 'eph', projectPath: repoDir },
      },
      {
        label: 'case(start) consult 模板',
        op: 'case',
        input: {
          action: 'start',
          requestId: 'r-w5-7',
          template: 'consult',
          retention: 'standby',
          brief: 'consult',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      },
      {
        label: 'case(start) single 指向 hermes-slot',
        op: 'case',
        input: {
          action: 'start',
          requestId: 'r-w5-8',
          template: 'single',
          retention: 'standby',
          brief: 'single hermes',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', workerId: 'hermes-slot' }],
        },
      },
      {
        label: 'case(start) single role=author+access=read 推导 purpose=implement 写目的绕过',
        op: 'case',
        input: {
          action: 'start',
          requestId: 'r-w5-9',
          template: 'single',
          retention: 'standby',
          brief: 'single author read bypass',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'author', access: 'read', profile: 'agy-acp' }],
        },
      },
    ];

    for (const c of forbiddenCalls) {
      await assert.rejects(
        () => service.handleCall({ op: c.op, input: c.input }),
        (err: unknown) =>
          err instanceof ContractError &&
          (err.code === ERROR_CODES.INVALID_INPUT || err.code === ERROR_CODES.UNSUPPORTED),
        `应 Fail-Closed 拒收：${c.label}`,
      );
    }

    assert.equal(store.listCases().items.length, 0);
    const pv = store.queryProjectsView({ includeActivity: true });
    assert.equal(pv.projects.length, 0);
    assert.equal(pv.standbySeats?.length ?? 0, 0);
    assert.equal(fs.readdirSync(worktreesDir).length, 0);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W5-E2：AGY 待命席全生命周期（首答待命/跨案 sources 消费 → 2/3 次 resume+delta 零旧题 → 冷回退不重放旧题 → ask_human/异常恢复保未完原题 → close 清理目录）', async () => {
  const dir = makeTempDir('ovsr-w5-e2-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const { registry, agyContexts, agyQueue } = createScriptedAgyRegistry();
  const engine = new CaseEngine({ instanceId: 'sc-w5-e2', store, drivers: registry, signals, runsDir, worktreesDir });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // Turn 1: 首派 standby -> waiting / converged / standby_ready
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-1', reportText: 'ANSWER_1_AUTH_OVERVIEW' }));
    const started = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-e2-t1',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        brief: 'BRIEF_T1_UNIQUE_MAP_AUTH',
        scope: ['src/auth/'],
        projectPath: repoDir,
      },
    })) as { caseId: string; runId: string; retention?: string };
    assert.equal(started.retention, 'standby');

    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.state === 'waiting' && st.activeRunCount === 0;
    });

    const st1 = store.queryCaseStatusView(started.caseId)!;
    assert.equal(st1.remainingRuns, 15);
    assert.ok(st1.currentV > 0, '留席有效完成必须推进 current_v');
    assert.equal(st1.exit?.class, 'converged');
    assert.equal(st1.exit?.reason, 'standby_ready');
    assert.deepEqual(st1.exit?.suggestedActions, ['resume', 'close']);
    assert.equal(st1.selectedReports?.[0]?.kind, 'delivery');
    assert.equal(st1.selectedReports?.[0]?.runId, started.runId);
    assert.equal(st1.selectedReports?.[0]?.postId, st1.currentV);

    const agySessionDir = agyContexts[0]?.sessionDir;
    assert.ok(agySessionDir && fs.existsSync(agySessionDir), '待命态严禁删除 AGY sessionDir');

    // 跨案 sources[] 直接消费处于 standby_ready 的有效交付
    agyQueue.push(() => ({ status: 'completed', reportText: 'CONSUMER_OK' }));
    const consumer = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-e2-consumer',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'consume standby seat report',
        sources: [{ caseId: started.caseId }],
        projectPath: repoDir,
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(consumer.caseId)?.state === 'closed');
    const consumerPrompt = agyContexts[1]?.rawPrompt ?? '';
    assert.match(consumerPrompt, /ANSWER_1_AUTH_OVERVIEW/, '跨案 sources[] 应直接消费待命席有效交付');

    // Turn 2: 省略 next 续问 Q2 -> 命中 resume + delta，旧 brief 零重复注入
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-1', reportText: 'ANSWER_2_JWT_SIGN' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t2',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        message: 'Q2_UNIQUE_HOW_JWT_SIGN',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 2 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const ctx2 = agyContexts[2]!;
    const p2 = ctx2.rawPrompt ?? '';
    assert.equal(ctx2.resumeSessionId, 'acp-sb-1');
    assert.match(p2, /Q2_UNIQUE_HOW_JWT_SIGN/);
    assert.match(p2, /src\/auth/);
    assert.ok(p2.includes(STANDBY_CHECKOUT_VERIFY_HINT));
    assert.doesNotMatch(p2, /BRIEF_T1_UNIQUE_MAP_AUTH/, 'Turn 2 delta 严禁重复注入旧 brief');

    // Turn 3: 显式 next:'continue' 续问 Q3 -> 命中 resume + delta，Q2 零重复注入
    const st2 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-1', reportText: 'ANSWER_3_REFRESH_TTL' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t3',
        caseId: started.caseId,
        expectedRevision: st2.revision,
        next: 'continue',
        message: 'Q3_UNIQUE_REFRESH_TTL',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 3 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const ctx3 = agyContexts[3]!;
    const p3 = ctx3.rawPrompt ?? '';
    assert.equal(ctx3.resumeSessionId, 'acp-sb-1');
    assert.match(p3, /Q3_UNIQUE_REFRESH_TTL/);
    assert.ok(p3.includes(STANDBY_CHECKOUT_VERIFY_HINT));
    assert.doesNotMatch(p3, /Q2_UNIQUE_HOW_JWT_SIGN/, 'Turn 3 delta 严禁重复注入旧问题 Q2');
    assert.doesNotMatch(p3, /BRIEF_T1_UNIQUE_MAP_AUTH/, 'Turn 3 delta 严禁重复注入旧 brief');

    // Turn 4: 模拟冷回退（删除 AGY sessionDir）-> 披露原因 + 稳定 brief + Q4，严禁重放已完旧题 Q2/Q3
    fs.rmSync(agySessionDir, { recursive: true, force: true });
    const st3 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-cold-4', reportText: 'ANSWER_4_CACHE_EVICT' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t4',
        caseId: started.caseId,
        expectedRevision: st3.revision,
        message: 'Q4_UNIQUE_CACHE_EVICTION',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 4 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const ctx4 = agyContexts[4]!;
    const p4 = ctx4.rawPrompt ?? '';
    assert.equal(ctx4.resumeSessionId, undefined, '冷回退应新起会话而非传旧 resumeSessionId');
    assert.match(p4, /session_dir_missing/, '冷回退须如实披露重置原因');
    assert.match(p4, /BRIEF_T1_UNIQUE_MAP_AUTH/, '冷回退须保留稳定 brief');
    assert.match(p4, /Q4_UNIQUE_CACHE_EVICTION/, '冷回退须注入本次新题');
    assert.ok(p4.includes(STANDBY_CHECKOUT_VERIFY_HINT));
    assert.doesNotMatch(p4, /Q2_UNIQUE_HOW_JWT_SIGN/, '冷回退严禁重放已完成旧题 Q2');
    assert.doesNotMatch(p4, /Q3_UNIQUE_REFRESH_TTL/, '冷回退严禁重放已完成旧题 Q3');

    // Turn 5: Q5 触发 ask_human -> Turn 6 删除 sessionDir 冷回退答复：必须保留未完原题 Q5 + 提问 + 答复，绝不重放 Q2/Q3/Q4
    const st4 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({
      status: 'completed',
      acpSessionId: 'acp-sb-cold-4',
      reportText: 'Need clarification\n```ovsr-action\n{"action":"ask_human","question":"ASK_Q5_WHICH_V5_BRANCH"}\n```',
    }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t5',
        caseId: started.caseId,
        expectedRevision: st4.revision,
        message: 'Q5_UNFINISHED_SCHEMA_CHECK',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 5 && st.state === 'waiting' && st.exit?.reason === 'ask_human';
    });

    fs.rmSync(agySessionDir, { recursive: true, force: true });
    const st5 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-cold-6', reportText: 'ANSWER_5_RESOLVED' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t6',
        caseId: started.caseId,
        expectedRevision: st5.revision,
        message: 'ANS_Q5_CHECK_V5_ONLY',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 6 && st.state === 'waiting' && st.exit?.reason === 'standby_ready';
    });
    const ctx6 = agyContexts[6]!;
    const p6 = ctx6.rawPrompt ?? '';
    assert.match(p6, /session_dir_missing/);
    assert.match(p6, /Q5_UNFINISHED_SCHEMA_CHECK/, '冷回退回答 ask_human 必须保留当前未完原题 Q5');
    assert.match(p6, /ASK_Q5_WHICH_V5_BRANCH/, '冷回退回答 ask_human 必须保留提问内容');
    assert.match(p6, /ANS_Q5_CHECK_V5_ONLY/, '冷回退回答 ask_human 必须保留人类答复');
    assert.doesNotMatch(p6, /Q2_UNIQUE_HOW_JWT_SIGN/);
    assert.doesNotMatch(p6, /Q4_UNIQUE_CACHE_EVICTION/);

    // Turn 7: Q7 失败中断 -> Turn 8 恢复：必须保留未完原题 Q7，绝不重放 Q2–Q5
    const st6 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'failed', reason: 'transient_err', acpSessionId: 'acp-sb-cold-6' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t7',
        caseId: started.caseId,
        expectedRevision: st6.revision,
        message: 'Q7_UNFINISHED_CRASH_QUERY',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 7 && st.state === 'waiting' && st.exit?.class === 'fault';
    });
    const st7 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-sb-8', reportText: 'ANSWER_7_RECOVERED' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2-t8',
        caseId: started.caseId,
        expectedRevision: st7.revision,
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 8 && st.state === 'waiting' && st.exit?.reason === 'standby_ready';
    });
    const ctx8 = agyContexts[8]!;
    const p8 = ctx8.rawPrompt ?? '';
    assert.match(p8, /Q7_UNFINISHED_CRASH_QUERY/, '中断未完查询恢复必须保留当前未完原题 Q7');
    assert.doesNotMatch(p8, /Q5_UNFINISHED_SCHEMA_CHECK/);
    assert.doesNotMatch(p8, /Q4_UNIQUE_CACHE_EVICTION/);

    // 显式 close -> 闭案并清理 AGY sessionDir
    const st8 = store.queryCaseStatus(started.caseId)!;
    assert.ok(fs.existsSync(agySessionDir), '闭案前 AGY sessionDir 仍应存在');
    await service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-e2-close',
        caseId: started.caseId,
        expectedRevision: st8.revision,
      },
    });
    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'closed');
    assert.equal(fs.existsSync(agySessionDir), false, '显式 close 后应安全清理 AGY sessionDir');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W5-E2R：返工回归（keepSessionDir 续问 + delta 图片去重与能力门禁 + 冷回退不重放 public 旧题且未完 public 仅注入一次 + 发送前取消不闭案保留目录）', async () => {
  const dir = makeTempDir('ovsr-w5-e2r-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const imgPath = path.join(repoDir, 'shot.png');
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const agyContexts: DriverStartContextPort[] = [];
  let agySupportsImages = true;
  const agyQueue: Array<(ctx: DriverStartContextPort) => {
    readonly status: 'completed' | 'cancelled';
    readonly reason?: string;
    readonly reportText?: string;
    readonly acpSessionId?: string;
    readonly beforeSendCancel?: boolean;
  }> = [];

  const registry = new DriverRegistry({ enableProbeCache: false });
  const agyDriver = createFakeDriver({
    id: 'agy-acp',
    capabilities: {
      stop: 'process',
      inlinePeer: true,
      resumeSession: true,
      supportsImages: true,
      supportsWorktree: true,
    },
    onStart: async (ctrl, ctx) => {
      agyContexts.push(ctx);
      if (ctx.sessionDir) {
        fs.mkdirSync(ctx.sessionDir, { recursive: true });
        fs.writeFileSync(path.join(ctx.sessionDir, 'state.txt'), ctx.runId, 'utf8');
      }
      const nextFn = agyQueue.shift();
      const res = nextFn
        ? nextFn(ctx)
        : { status: 'completed' as const, reportText: 'OK', acpSessionId: `acp-${ctx.runId}` };
      if (res.beforeSendCancel) {
        ctrl.settle({
          status: 'cancelled',
          reason: 'cancelled_before_send',
          endTurnReceived: false,
        });
        return;
      }
      const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.runId}`;
      const binding = {
        ...(ctx.sessionMeta ?? {}),
        acpSessionId: sid,
        geminiDir: ctx.sessionDir ?? '',
        ...(ctx.pendingDeliveryMeta ?? {}),
      };
      await ctrl.triggerBeforeSend({ binding });
      await ctrl.triggerStarted({ binding });
      ctrl.settle({
        status: res.status,
        reason: res.reason,
        reportText: res.reportText,
        endTurnReceived: res.status === 'completed',
        bindingPatch: binding,
      });
    },
  });
  registry.registerAdapter({
    id: agyDriver.id,
    label: agyDriver.label,
    transport: agyDriver.transport,
    implemented: agyDriver.implemented,
    capabilities: agyDriver.capabilities,
    async probe() {
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: {
          adapter: 'agy-acp',
          role: 'agy',
          stop: 'process',
          inlinePeer: true,
          resumeSession: true,
          supportsImages: agySupportsImages,
          supportsWorktree: true,
          memoryIsolation: 'none',
          defaultMemoryScope: null,
        },
      };
    },
    start(ctx) {
      return agyDriver.start(ctx);
    },
  });

  const engine = new CaseEngine({ instanceId: 'sc-w5-e2r', store, drivers: registry, signals, runsDir, worktreesDir });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. 首派传 keepSessionDir:true + imagePaths:[imgPath] -> 落 standby_ready，记录 deliveredImagePaths
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r1', reportText: 'ANS_IMG_1' }));
    const started = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-e2r-1',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        keepSessionDir: true,
        imagePaths: [imgPath],
        brief: 'BRIEF_E2R_INIT',
        projectPath: repoDir,
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'standby_ready');
    assert.equal(agyContexts[0]?.images?.length, 1);
    const agySessionDir = agyContexts[0]!.sessionDir!;
    assert.ok(fs.existsSync(agySessionDir));

    // 2. 删除首轮图片且模拟驱动 supportsImages=false，用 messageScope:'public' 续问 Q2：
    //    验证 keepSessionDir 不阻断首次续问 + delta 去重已投递图片 + 发前能力门禁放行纯文本续问
    fs.rmSync(imgPath, { force: true });
    agySupportsImages = false;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r1', reportText: 'ANS_PUB_2' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-2',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        message: 'Q2_PUBLIC_COMPLETED_TOKEN',
        messageScope: 'public',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 2 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const ctx2 = agyContexts[1]!;
    assert.equal(ctx2.resumeSessionId, 'acp-r1');
    assert.equal(ctx2.images, undefined, 'delta 续问严禁重复投递首轮已交付图片');
    assert.equal(ctx2.imagePaths, undefined, 'delta 续问应清空已交付 imagePaths');

    // 3. 删除 AGY sessionDir 触发冷回退续问 Q3：严禁重放已完成的 public 旧题 Q2
    agySupportsImages = true;
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.rmSync(agySessionDir, { recursive: true, force: true });
    const st2 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r3', reportText: 'ANS_COLD_3' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-3',
        caseId: started.caseId,
        expectedRevision: st2.revision,
        message: 'Q3_COLD_AFTER_PUBLIC',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 3 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const p3 = agyContexts[2]?.rawPrompt ?? '';
    assert.match(p3, /Q3_COLD_AFTER_PUBLIC/);
    assert.doesNotMatch(p3, /Q2_PUBLIC_COMPLETED_TOKEN/, '冷回退严禁重放已完成 public 旧题 Q2');

    // 4. 冷回退后的 delta 续问 Q4 同样严禁复活 Q2_PUBLIC_COMPLETED_TOKEN
    const st3 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r3', reportText: 'ANS_DELTA_4' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-4',
        caseId: started.caseId,
        expectedRevision: st3.revision,
        message: 'Q4_DELTA_AFTER_COLD',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 4 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const p4 = agyContexts[3]?.rawPrompt ?? '';
    assert.match(p4, /Q4_DELTA_AFTER_COLD/);
    assert.doesNotMatch(p4, /Q2_PUBLIC_COMPLETED_TOKEN/, '冷回退后的 delta 亦严禁复活已完 public 旧题');

    // 5. 未完 public 追问触发 ask_human -> 冷回退答复：未完 public 原题仅注入一次（严禁同时进通用指令段与未完原题段）
    const st4 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({
      status: 'completed',
      acpSessionId: 'acp-r3',
      reportText: 'Ask\n```ovsr-action\n{"action":"ask_human","question":"ASK_PUB_Q5"}\n```',
    }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-5',
        caseId: started.caseId,
        expectedRevision: st4.revision,
        message: 'Q5_PUBLIC_UNFINISHED_TOKEN',
        messageScope: 'public',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 5 && st.state === 'waiting' && st.exit?.reason === 'ask_human';
    });

    fs.rmSync(agySessionDir, { recursive: true, force: true });
    const st5 = store.queryCaseStatus(started.caseId)!;
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r6', reportText: 'ANS_PUB_5_DONE' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-6',
        caseId: started.caseId,
        expectedRevision: st5.revision,
        message: 'ANS_FOR_PUB_Q5',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 6 && st.state === 'waiting' && st.exit?.reason === 'standby_ready';
    });
    const p6 = agyContexts[5]?.rawPrompt ?? '';
    const q5Matches = p6.match(/Q5_PUBLIC_UNFINISHED_TOKEN/g) ?? [];
    assert.equal(q5Matches.length, 1, `未完 public 原题在冷回退中只能注入一次，实际出现 ${q5Matches.length} 次`);
    assert.match(p6, /ASK_PUB_Q5/);
    assert.match(p6, /ANS_FOR_PUB_Q5/);
    assert.doesNotMatch(p6, /Q2_PUBLIC_COMPLETED_TOKEN/);

    // 6. 续问期间发送前取消（cancelled_before_send）：保留退款与中断事实、维持 waiting 不闭案且保留 AGY sessionDir，后续可恢复
    const st6 = store.queryCaseStatus(started.caseId)!;
    const budgetBeforeCancel = st6.remainingRuns;
    agyQueue.push(() => ({ status: 'cancelled', reason: 'cancelled_before_send', beforeSendCancel: true }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-7',
        caseId: started.caseId,
        expectedRevision: st6.revision,
        message: 'Q7_CANCELLED_BEFORE_SEND',
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 7 && st.state === 'waiting' && st.activeRunCount === 0;
    });
    const st7 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st7.state, 'waiting', '待命席发送前取消严禁自动闭案');
    assert.equal(st7.exit?.class, 'interrupted');
    assert.equal(st7.exit?.reason, 'cancelled_before_send');
    assert.equal(st7.remainingRuns, budgetBeforeCancel, '发送前取消应退还本次扣除的运行预算');
    assert.ok(fs.existsSync(agySessionDir), '待命席发送前取消严禁清理 AGY sessionDir');

    // 从 cancelled_before_send 恢复后正常回到 standby_ready
    agyQueue.push(() => ({ status: 'completed', acpSessionId: 'acp-r6', reportText: 'ANS_RECOVERED_7' }));
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-e2r-8',
        caseId: started.caseId,
        expectedRevision: st7.revision,
      },
    });
    await waitUntil(() => {
      const st = store.queryCaseStatus(started.caseId);
      return st?.segment === 8 && st.state === 'waiting' && st.exit?.reason === 'standby_ready';
    });
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
