// tests/integration/gate4-r3-regressions.test.ts — Gate 4 R3 盲审 10 项根因定向回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore, realpathSafe } from '@ovsr/platform';
import { DriverRegistry } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';

const withTempDir = (prefix: string): string => realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

const SETTLED_EV: StopEvidence = {
  protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null,
};

function createScriptedAdapter(
  id: 'codex-gpt' | 'agy-acp' | 'hermes-acp',
  handler: (ctx: DriverStartContextPort) => Promise<DriverRunOutcomePort>,
) {
  return {
    id,
    label: `Scripted ${id}`,
    transport: 'stdio' as const,
    implemented: true,
    capabilities: {
      stop: id === 'codex-gpt' ? ('external' as const) : id === 'hermes-acp' ? ('protocol' as const) : ('process' as const),
      inlinePeer: id !== 'codex-gpt',
      resumeSession: true,
      supportsImages: id === 'agy-acp',
      supportsWorktree: true,
      memoryIsolation: id === 'hermes-acp' ? ('session_rules' as const) : ('none' as const),
      defaultMemoryScope: id === 'hermes-acp' ? ('case' as const) : null,
    },
    async probe() {
      return { id, available: true, reason: null, warnings: [] };
    },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      const outcome = handler(ctx);
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: false,
        async stop() { return null; },
        wait: () => outcome,
      };
    },
  };
}

test('R3-1：样本 D 处于 waiting 的旧持久 Codex single（误标 sessionMode:ephemeral）禁止被其他未闭案抢占线程', async () => {
  const dir = withTempDir('ovsr-g4-r3-1-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedAdapter('codex-gpt', async (ctx) => {
      const b = { threadId: ctx.threadId ?? 'thr-new', turnId: 't-1', ephemeral: false };
      await ctx.hooks?.onStarted?.({ binding: b });
      return { status: 'completed', reportText: 'ok', endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
    }),
  );
  const engine = new CaseEngine({ instanceId: 'sc-r3-1', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const now = new Date().toISOString();
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES (?, 'single', 'p1', ?, 'legacy', 'brief', '{}', ?, 'waiting', 'paused', 1, 1, 1, '{}', 0, 0, ?, ?)`,
    ).run('case-legacy-d', repoDir, JSON.stringify([{ id: 'worker', adapter: 'codex-gpt', role: 'worker', access: 'read' }]), now, now);
    rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, status, reason, send_state, created_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, 'worker', 'codex-gpt', 'research', 'read', 'old-sc', '{}', '{}', ?, NULL, 'completed', 'completed', 'bound', ?, ?, ?, ?)`,
    ).run('run-legacy-d', 'case-legacy-d', JSON.stringify({ sessionMode: 'ephemeral', threadId: 'old-L', turnId: 'turn-old-1' }), now, now, now, now);

    // 读边界归一化应识别为持久并投影 threadId
    const statusView = store.queryRunStatusView('run-legacy-d', 'external');
    assert.equal(statusView?.threadId, 'old-L');

    // 另一 Case 试图显式抢占 old-L 必须报 BUSY/session_busy
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: 'r3-1-hijack',
          brief: 'hijack attempt',
          projectPath: repoDir,
          blind: false,
          members: [{ id: 'p1', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'advisor', purpose: 'research', access: 'read', threadId: 'old-L' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-2：review_loop implement 阶段经 ask_peer 返航 ask_return 必须续聊作者持久线程而非强制冷启', async () => {
  const dir = withTempDir('ovsr-g4-r3-2-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const authorContexts: DriverStartContextPort[] = [];
  let authorTurn = 0;

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createScriptedAdapter('codex-gpt', async (ctx) => {
        if (ctx.memberId === 'author') {
          authorContexts.push(ctx);
          authorTurn += 1;
          const tid = ctx.threadId ?? 'thr-author-impl-1';
          const turnId = `turn-a-${authorTurn}`;
          const b = { ...(ctx.sessionMeta ?? {}), threadId: tid, turnId, ephemeral: false };
          await ctx.hooks?.onStarted?.({ binding: b });
          if (authorTurn === 1) {
            return {
              status: 'completed',
              reportText: '需要问顾问\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"确认接口"}\n```',
              endTurnReceived: true,
              stopEvidence: SETTLED_EV,
              bindingPatch: b,
            };
          }
          return {
            status: 'completed',
            reportText: '实现完成\n```ovsr-action\n{"action":"complete"}\n```',
            endTurnReceived: true,
            stopEvidence: SETTLED_EV,
            bindingPatch: b,
          };
        }
        // reviewer / advisor
        const b = { ...(ctx.sessionMeta ?? {}), ephemeral: ctx.ephemeral === true };
        await ctx.hooks?.onStarted?.({ binding: b });
        if (ctx.memberId === 'rev') {
          return {
            status: 'completed',
            reportText: '通过\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
            endTurnReceived: true,
            stopEvidence: SETTLED_EV,
            bindingPatch: b,
          };
        }
        return {
          status: 'completed',
          reportText: '接口契约确认无误',
          endTurnReceived: true,
          stopEvidence: SETTLED_EV,
          bindingPatch: b,
        };
      }),
    );

  const engine = new CaseEngine({ instanceId: 'sc-r3-2', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r3-2-start',
        policy: 'verify_loop',
        brief: 'implement ask_return resume test',
        projectPath: repoDir,
        maxRuns: 8,
        members: [
          { id: 'author', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'author', purpose: 'implement', access: 'write', inlinePeer: false, canAsk: ['adv'] },
          { id: 'rev', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'reviewer', purpose: 'review', access: 'read' },
          { id: 'adv', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'advisor', purpose: 'research', access: 'read' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(authorContexts.length, 2);
    assert.equal(authorContexts[0]!.threadId, undefined);
    // 第 2 次（implement 阶段 ask_return）必须续聊首轮线程且启用 delta 上下文
    assert.equal(authorContexts[1]!.threadId, 'thr-author-impl-1');
    assert.equal(authorContexts[1]!.expectedLastTurnId, 'turn-a-1');
    const authorRun2 = store.queryRunDetail(authorContexts[1]!.runId, 'internal_gather')!;
    assert.equal(authorRun2.binding['resumedFromRunId'], authorContexts[0]!.runId);
    const p2 = authorContexts[1]!.rawPrompt ?? authorContexts[1]!.prompt ?? '';
    assert.ok(p2.length > 0 && !p2.includes('[委托简报]'), `delta 模式应非空且省略重复委托简报：${p2}`);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-3：V6 case.open ephemeralTriState 严格幂等重放与冲突拦截，且复用历史 V5 start requestId 必 fail-closed', async () => {
  const dir = withTempDir('ovsr-g4-r3-3-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedAdapter('codex-gpt', async (ctx) => {
      await ctx.hooks?.onStarted?.({ binding: { ephemeral: ctx.ephemeral === true } });
      return { status: 'completed', reportText: 'ok', endTurnReceived: true, stopEvidence: SETTLED_EV };
    }),
  );
  const engine = new CaseEngine({ instanceId: 'sc-r3-3', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const baseInput = {
      action: 'open' as const,
      brief: 'v6 consult replay check',
      projectPath: repoDir,
      blind: false,
      members: [{ id: 'p1', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'advisor', purpose: 'research', access: 'read' }],
    };

    // 1. V6 open 显式 ephemeral:false -> 同参重放幂等，省略或改为 true 报 REQUEST_CONFLICT
    const opened = (await service.handleCall({ op: 'case', input: { ...baseInput, requestId: 'req-v6-open-eph', ephemeral: false } })) as { replayed: boolean; caseId: string };
    assert.equal(opened.replayed, false);
    await waitUntil(() => store.queryCaseStatus(opened.caseId)?.state === 'waiting');

    const replaySame = (await service.handleCall({ op: 'case', input: { ...baseInput, requestId: 'req-v6-open-eph', ephemeral: false } })) as { replayed: boolean; caseId: string };
    assert.equal(replaySame.replayed, true);
    assert.equal(replaySame.caseId, opened.caseId);

    for (const bad of [{}, { ephemeral: true }]) {
      await assert.rejects(
        () => service.handleCall({ op: 'case', input: { ...baseInput, requestId: 'req-v6-open-eph', ...bad } }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      );
    }

    // 2. 历史 V5 action:'start' 控制帖 requestId 被 V6 open 复用时必须 fail-closed（REQUEST_CONFLICT）
    const now = new Date().toISOString();
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES ('case-legacy-c-1', 'consult', 'p1', ?, 'legacy-c', ?, '{}', '[]', 'waiting', 'consult_gathered', 1, 1, 7, '{}', 0, 0, ?, ?)`,
    ).run(repoDir, baseInput.brief, now, now);
    rawDb.prepare(
      `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
       VALUES ('case-legacy-c-1', 1, 'control', 'req-legacy-c-1', ?, ?, ?)`,
    ).run(
      JSON.stringify({ action: 'start', canonicalIntent: '{}', frozenCwd: repoDir }),
      JSON.stringify({ accepted: true, requestId: 'req-legacy-c-1', caseId: 'case-legacy-c-1' }),
      now,
    );
    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { ...baseInput, requestId: 'req-legacy-c-1' } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-4：V6 case.open 顶层 blind:false 默认 Codex ephemeral:true，且 imagePaths 传给不支持图片驱动必拒收 UNSUPPORTED', async () => {
  const dir = withTempDir('ovsr-g4-r3-4-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgFile = path.join(repoDir, 'a.png');
  fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const seenContexts: DriverStartContextPort[] = [];
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createScriptedAdapter('codex-gpt', async (ctx) => {
        seenContexts.push(ctx);
        await ctx.hooks?.onStarted?.({ binding: { ephemeral: ctx.ephemeral === true } });
        return { status: 'completed', reportText: 'done', endTurnReceived: true, stopEvidence: SETTLED_EV };
      }),
    )
    .registerAdapter(
      createScriptedAdapter('agy-acp', async (ctx) => {
        await ctx.hooks?.onStarted?.({});
        return { status: 'completed', reportText: 'done', endTurnReceived: true, stopEvidence: SETTLED_EV };
      }),
    );

  const engine = new CaseEngine({ instanceId: 'sc-r3-4', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. V6 非盲 consult 默认 Codex ephemeral:true
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r3-4-prec-1',
        brief: 'v6 blind false default ephemeral',
        projectPath: repoDir,
        blind: false,
        members: [{ id: 'g1', profile: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seenContexts.length, 1);
    assert.equal(seenContexts[0]!.ephemeral, true);

    // 2. imagePaths 传给 gpt-expert（supportsImages:false）必须被能力预检拒收 UNSUPPORTED
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: 'r3-4-img-check',
          brief: 'imagePaths cap check',
          projectPath: repoDir,
          imagePaths: [imgFile],
          members: [{ id: 'g1', profile: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-5：顺序 salon 后续成员首次发言落实 member.threadId、冷启不倒退，且同案多席共享线程报 BUSY', async () => {
  const dir = withTempDir('ovsr-g4-r3-5-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const seenByMember: Record<string, DriverStartContextPort[]> = { s1: [], s2: [] };
  let s2Calls = 0;

  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedAdapter('codex-gpt', async (ctx) => {
      (seenByMember[ctx.memberId] ??= []).push(ctx);
      if (ctx.memberId === 's2') {
        s2Calls += 1;
        if (s2Calls === 1) {
          // 首轮收到 target-b 并以 external_thread_activity 阻断，检验第 2 轮冷启不倒退回 target-b
          await ctx.hooks?.onBeforeSend?.({ binding: { threadId: ctx.threadId ?? 'missing', ephemeral: false } });
          return { status: 'blocked', reason: 'external_thread_activity', preStartBlocked: true, stopEvidence: SETTLED_EV };
        }
        const b = { ...(ctx.sessionMeta ?? {}), threadId: ctx.threadId ?? 'thr-s2-fresh', turnId: `t-s2-${s2Calls}`, ephemeral: false };
        await ctx.hooks?.onStarted?.({ binding: b });
        return { status: 'completed', reportText: 's2 done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
      }
      const b = { ...(ctx.sessionMeta ?? {}), threadId: ctx.threadId ?? 'thr-s1-owned', turnId: 't-s1-1', ephemeral: false };
      await ctx.hooks?.onStarted?.({ binding: b });
      return { status: 'completed', reportText: 's1 speaks', endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
    }),
  );

  const engine = new CaseEngine({ instanceId: 'sc-r3-5', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. 建案期两席声明同一 threadId 必须立即报 BUSY/session_busy
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: 'r3-5-dup-start',
          policy: 'round_robin',
          blind: false,
          brief: 'dup thread salon',
          projectPath: repoDir,
          members: [
            { id: 's1', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', purpose: 'research', access: 'read', threadId: 'dup-thr' },
            { id: 's2', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', purpose: 'research', access: 'read', threadId: 'dup-thr' },
          ],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );

    // 2. s2 声明独立 target-b，s1 先发言后 s2 首次出场必须收到 target-b
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r3-5-seq-ok',
        policy: 'round_robin',
        blind: false,
        brief: 'seq salon target-b',
        projectPath: repoDir,
        maxRuns: 8,
        members: [
          { id: 's1', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', purpose: 'research', access: 'read', threadId: 'target-b' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seenByMember['s2']!.length, 1);
    assert.equal(seenByMember['s2']![0]!.threadId, 'target-b');

    // 恢复 s2 继续发言：由于首轮 blocked(external_thread_activity)，第 2 轮冷启绝不倒退重入 target-b
    const st1 = store.queryCaseStatus(started.caseId)!;
    await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'r3-5-step-s2', caseId: started.caseId, expectedRevision: st1.revision, next: 'continue', targetMembers: ['s2'] },
    });
    await waitUntil(() => (seenByMember['s2']?.length ?? 0) >= 2 && store.queryCaseStatus(started.caseId)?.activeRunCount === 0);
    assert.equal(seenByMember['s2']![1]!.threadId, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-6：强制隔离 Hermes 盲审/ask_reply 不回写 sessionKey，Codex 裸 sessionKey 规范化为 codex-thread:<id>', async () => {
  const dir = withTempDir('ovsr-g4-r3-6-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  let releaseHold!: () => void;
  const holdPromise = new Promise<void>((r) => { releaseHold = r; });
  let seenCodexSessionKey: string | undefined;

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createScriptedAdapter('hermes-acp', async (ctx) => {
        await ctx.hooks?.onStarted?.({});
        if (ctx.sessionKey === 'custom:hermes-lock') {
          await holdPromise;
        }
        return { status: 'completed', reportText: 'hermes ok', endTurnReceived: true, stopEvidence: SETTLED_EV };
      }),
    )
    .registerAdapter(
      createScriptedAdapter('codex-gpt', async (ctx) => {
        seenCodexSessionKey = ctx.sessionKey;
        const b = { threadId: 'thr-bare-1', turnId: 't-1', ephemeral: false };
        await ctx.hooks?.onStarted?.({ binding: b });
        return { status: 'completed', reportText: 'codex ok', endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
      }),
    );

  const cfgPath6 = path.join(dir, 'workers.json');
  fs.writeFileSync(
    cfgPath6,
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
      slots: { worker: { adapter: 'hermes-acp', memoryScope: 'case' } },
    }),
    'utf8',
  );
  const engine = new CaseEngine({ instanceId: 'sc-r3-6', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader: new WorkersConfigLoader(cfgPath6) });

  try {
    // 1. 先占用 custom:hermes-lock
    const holder = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-6-hold',
        profile: 'worker',
        brief: 'HOLD_KEY',
        projectPath: repoDir,
        sessionKey: 'custom:hermes-lock',
      },
    })) as { runId: string };
    let holderEntered = false;
    await waitUntil(() => {
      const st = store.queryRunStatus(holder.runId);
      if (st && st.status !== 'starting' && st.status !== 'running') {
        throw new Error(`holder unexpected terminal status: ${JSON.stringify(st)}`);
      }
      holderEntered = st?.status === 'running';
      return holderEntered;
    }, 3_000);

    // 2. 独立盲审 consult 的 Hermes 成员即使传入同名 sessionKey，也必须清空不撞锁且不回写 runs.session_key
    const blind = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r3-6-blind-hermes',
        blind: true,
        brief: 'blind hermes',
        projectPath: repoDir,
        members: [{ id: 'h1', profile: 'worker', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'custom:hermes-lock' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(blind.caseId)?.state === 'waiting');
    const blindRun = store.queryRunDetail(blind.runIds[0]!, 'internal_gather')!;
    assert.equal(blindRun.status, 'completed');
    assert.equal(blindRun.sessionKey, null);

    // 3. Codex 裸 sessionKey 经 open 帖提取必须规范为 codex-thread:<id>
    const bare = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r3-6-codex-bare',
        blind: false,
        ephemeral: false,
        brief: 'bare key norm',
        projectPath: repoDir,
        members: [{ id: 'c1', profile: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'bare_thr_99' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(bare.caseId)?.state === 'waiting');
    assert.equal(seenCodexSessionKey, 'codex-thread:bare_thr_99');
    assert.equal(store.queryRunDetail(bare.runIds[0]!, 'internal_gather')?.sessionKey, 'codex-thread:bare_thr_99');
  } finally {
    releaseHold();
    await new Promise((r) => setTimeout(r, 40));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-7：样本 B 仅在 gather.payload.replies 内嵌公开答卷（无独立 reply 帖）在 delta 返工提示中完整保留', async () => {
  const dir = withTempDir('ovsr-g4-r3-7-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  let reworkPrompt = '';
  let authorReworkThreadId: string | undefined;
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedAdapter('codex-gpt', async (ctx) => {
      if (ctx.memberId === 'author') {
        reworkPrompt = ctx.rawPrompt ?? ctx.prompt ?? ctx.brief ?? '';
        authorReworkThreadId = ctx.threadId;
      }
      const b = { ...(ctx.sessionMeta ?? {}), threadId: ctx.threadId ?? 'thr-b', turnId: 't-rework-2', ephemeral: ctx.ephemeral === true };
      await ctx.hooks?.onStarted?.({ binding: b });
      if (ctx.memberId === 'rev1') {
        return {
          status: 'completed',
          reportText: 'approved\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
          endTurnReceived: true,
          stopEvidence: SETTLED_EV,
          bindingPatch: b,
        };
      }
      return {
        status: 'completed',
        reportText: 'fixed\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
        endTurnReceived: true,
        stopEvidence: SETTLED_EV,
        bindingPatch: b,
      };
    }),
  );

  const engine = new CaseEngine({ instanceId: 'sc-r3-7', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const now = new Date().toISOString();
    const foldedCwd = repoDir.replaceAll('\\', '/').toLowerCase();
    const members = [
      { id: 'author', seatKind: 'inline', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'author', purpose: 'implement', access: 'write' },
      { id: 'rev1', seatKind: 'inline', profile: 'gpt-expert', adapter: 'codex-gpt', role: 'reviewer', purpose: 'review', access: 'read' },
    ];
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES (?, 'review_loop', 'p1', ?, 'legacy-b', 'brief', ?, ?, 'waiting', 'review_unverified', 2, 1, 6, '{}', 10, 11, ?, ?)`,
    ).run(
      'case-legacy-b',
      repoDir,
      JSON.stringify({
        protocolVersion: 1,
        independentReview: true,
        maxRuns: 12,
        maxReworks: 2,
        caseCwd: repoDir,
        v6: { version: 6, kind: 'room', policy: 'verify_loop', blind: true, nextInlineSlot: 2, rosterRevision: 0, removedMemberIds: [] },
      }),
      JSON.stringify(members),
      now,
      now,
    );
    rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES ('ws-b', ?, ?, ?, 'direct', NULL, 'case-legacy-b', NULL, '{}', ?, ?)`,
    ).run(`dir:${foldedCwd}`, repoDir, `dir:${foldedCwd}`, now, now);
    rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, status, reason, send_state, created_at, updated_at, ended_at, released_at)
       VALUES ('run-a1', 'case-legacy-b', 1, 'author', 'ws-b', 'codex-gpt', 'implement', 'write', 'old', ?, '{}', ?, 'codex-thread:thr-b', 'completed', 'completed', 'bound', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({ turnContext: { stage: 'implement', cycle: 0 } }),
      JSON.stringify({
        sessionMode: 'persistent',
        threadId: 'thr-b',
        turnId: 't-impl-1',
        ephemeral: false,
        fingerprint: { adapter: 'codex-gpt', model: null, thoughtLevel: null, mode: 'auto', access: 'write', cwdFolded: foldedCwd },
      }),
      now, now, now, now,
    );
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
       VALUES (10, 'case-legacy-b', 1, 'delivery', 'author', 'run-a1', ?, ?)`,
    ).run(JSON.stringify({ reviewBasis: { kind: 'live' }, isValidDelivery: true }), now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, to_members_json, ref_post_id, payload_json, created_at)
       VALUES (11, 'case-legacy-b', 1, 'question', '["rev1"]', 10, ?, ?)`,
    ).run(JSON.stringify({ kind: 'solicit', independentReview: true, deliveryPostId: 10 }), now);
    // 仅在 gather.payload.replies 中保留评审意见（无独立 reply 帖，且含无 postId 项）
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
       VALUES (12, 'case-legacy-b', 1, 'gather', 11, ?, ?)`,
    ).run(
      JSON.stringify({
        kind: 'gather',
        deliveryPostId: 10,
        solicitPostId: 11,
        replies: [{ fromMember: 'rev1', preview: 'LEGACY_EMBEDDED_FEEDBACK_MUST_APPEAR', verdict: 'changes_requested' }],
      }),
      now,
    );

    await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'r3-7-rework', caseId: 'case-legacy-b', expectedRevision: 2, next: 'rework' },
    });
    await waitUntil(() => store.queryCaseStatus('case-legacy-b')?.state === 'waiting', 5_000);
    assert.equal(authorReworkThreadId, 'thr-b');
    assert.ok(reworkPrompt.includes('LEGACY_EMBEDDED_FEEDBACK_MUST_APPEAR'), `返工提示缺少内嵌评审意见：${reworkPrompt}`);
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-8 & R3-9 & R3-10：workers 单 fd 超限/目录防护、Hermes 单发 memoryScope 冻结快照、list(full) 投影 threadId', async () => {
  const dir = withTempDir('ovsr-g4-r3-8910-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const cfgPath = path.join(dir, 'workers.json');
  const dirCfgPath = path.join(dir, 'workers-as-dir');
  fs.mkdirSync(dirCfgPath, { recursive: true });

  // R3-8: 单 fd 校验：先读合法 v2，再替换为超 1 MiB 合法 JSON 必须拒绝且不污染 lastValid；目录路径返回 workers_config_not_regular_file
  const validV2 = {
    schemaVersion: 2,
    revision: 5,
    driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
    slots: {
      worker: { adapter: 'hermes-acp', memoryScope: 'case' },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(validV2), 'utf8');
  const loader = new WorkersConfigLoader(cfgPath);
  const ok1 = await loader.loadHot();
  assert.equal(ok1.status, 'ok');
  assert.equal(ok1.config.revision, 5);

  const oversized = JSON.stringify({ ...validV2, revision: 6, pad: 'x'.repeat(1024 * 1024 + 128) });
  fs.writeFileSync(cfgPath, oversized, 'utf8');
  const fb = await loader.loadHot();
  assert.equal(fb.status, 'fallback');
  assert.equal(fb.config.revision, 5);
  assert.ok(fb.workerWarnings.some((w) => w.startsWith('workers_config_too_large:')));

  const dirLoader = new WorkersConfigLoader(dirCfgPath);
  const dirRes = await dirLoader.loadHot();
  assert.equal(dirRes.status, 'fallback');
  assert.ok(dirRes.workerWarnings.includes('workers_config_not_regular_file'));

  // 恢复合法配置以测 R3-9 & R3-10
  fs.writeFileSync(cfgPath, JSON.stringify(validV2), 'utf8');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createScriptedAdapter('hermes-acp', async (ctx) => {
        await ctx.hooks?.onStarted?.({});
        return { status: 'completed', reportText: 'h-done', endTurnReceived: true, stopEvidence: SETTLED_EV };
      }),
    )
    .registerAdapter(
      createScriptedAdapter('codex-gpt', async (ctx) => {
        const b = { threadId: 'thr-list-full-1', turnId: 't-1', ephemeral: false };
        await ctx.hooks?.onStarted?.({ binding: b });
        return { status: 'completed', reportText: 'c-done', endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
      }),
    );

  const engine = new CaseEngine({ instanceId: 'sc-r3-910', store, drivers: registry, signals: createSignalsStore(path.join(dir, 'sig')), runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader: loader });

  try {
    // R3-9: 槽位默认 memoryScope='case'，单发显式 memoryScope='project' 时冻结 execution_json.memoryScope 必须为 'project'
    const dispH = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-9-hermes-scope',
        profile: 'worker',
        memoryScope: 'project',
        brief: 'hermes scope snapshot check',
        projectPath: repoDir,
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(dispH.runId)?.status === 'completed');
    const hDetail = store.queryRunDetail(dispH.runId, 'external')!;
    assert.equal(hDetail.execution['memoryScope'], 'project');
    assert.ok(hDetail.memoryKey?.startsWith('hermes:project:'));

    // R3-10: query(view:'list', detail:'full') 为可见持久 Codex Run 投影 threadId，compact 不带
    const dispC = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-10-codex-list',
        profile: 'gpt-expert',
        ephemeral: false,
        brief: 'list full threadId check',
        projectPath: repoDir,
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(dispC.runId)?.status === 'completed');

    const fullList = (await service.handleCall({
      op: 'query',
      input: { view: 'list', detail: 'full' },
    })) as { runs: Array<{ runId: string; threadId?: string }> };
    const foundFull = fullList.runs.find((it) => it.runId === dispC.runId);
    assert.equal(foundFull?.threadId, 'thr-list-full-1');

    const compactList = (await service.handleCall({
      op: 'query',
      input: { view: 'list', detail: 'compact' },
    })) as { runs: Array<{ runId: string; threadId?: string }> };
    const foundCompact = compactList.runs.find((it) => it.runId === dispC.runId);
    assert.equal(foundCompact?.threadId, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
