// tests/integration/w4-blind-seed-and-self-only.test.ts — Wave 4 集成测：A/B 隔离持久盲审 seed（AGY+Codex）→ 完整广播 → self_only 同席增量复核 + 全部 5 类 Fail-Closed 拒链

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

interface CapturedDriverCall {
  readonly runId: string;
  readonly memberId: string;
  readonly adapter: string;
  readonly prompt: string;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly resumeSessionId?: string;
  readonly sessionDir?: string;
  readonly keepSessionDir?: boolean;
  readonly threadTitleKind?: string;
  readonly peerMcpActive: boolean;
  readonly isolatedBlindSeed?: boolean;
}

function makeDriversRecorder(
  worktreesDir: string,
  storeRef: { current: Awaited<ReturnType<typeof openStore>> | null },
  behavior: (ctx: DriverStartContextPort, memberId: string) => {
    readonly status?: 'completed' | 'failed';
    readonly reportText?: string;
    readonly omitAnchor?: boolean;
  },
): { readonly drivers: DriverRegistryPort; readonly calls: CapturedDriverCall[] } {
  const calls: CapturedDriverCall[] = [];
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt' | 'hermes-acp'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: async (ctx) => {
      const store = storeRef.current!;
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const sessionDir = ctx.sessionDir ?? path.join(worktreesDir, 'agy-sessions', ctx.runId);
      if (id === 'agy-acp') fs.mkdirSync(sessionDir, { recursive: true });
      calls.push({
        runId: ctx.runId,
        memberId: rd.memberId,
        adapter: id,
        prompt: ctx.rawPrompt ?? ctx.brief ?? '',
        ephemeral: ctx.ephemeral,
        threadId: ctx.threadId,
        resumeSessionId: ctx.resumeSessionId,
        sessionDir: ctx.sessionDir,
        keepSessionDir: ctx.keepSessionDir,
        threadTitleKind: ctx.threadTitleKind,
        peerMcpActive: Boolean(ctx.mcpServers && ctx.mcpServers.length > 0),
        isolatedBlindSeed: ctx.sessionMeta?.isolatedBlindSeed === true,
      });

      const beh = behavior(ctx, rd.memberId);
      const binding: Record<string, unknown> = {
        ...(ctx.sessionMeta ?? {}),
        ...(ctx.pendingDeliveryMeta?.deliveredDirectivePostIds?.length
          ? { deliveredDirectivePostIds: [...ctx.pendingDeliveryMeta.deliveredDirectivePostIds] }
          : {}),
        ...(ctx.pendingDeliveryMeta?.deliveredReplyPostIds?.length
          ? { deliveredReplyPostIds: [...ctx.pendingDeliveryMeta.deliveredReplyPostIds] }
          : {}),
      };
      if (!beh.omitAnchor) {
        if (id === 'agy-acp') {
          binding['acpSessionId'] = ctx.resumeSessionId ?? `acp-seed-${rd.memberId}-${ctx.runId}`;
          binding['geminiDir'] = sessionDir;
        } else if (id === 'codex-gpt') {
          binding['threadId'] = ctx.threadId ?? `thr-seed-${rd.memberId}-${ctx.runId}`;
          binding['turnId'] = `turn-${ctx.runId}`;
          binding['ephemeral'] = ctx.ephemeral === true;
        }
      }

      const handle: DriverRunHandlePort = {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        wait: async () => {
          await ctx.hooks?.onStarted?.({ activityText: 'started', binding });
          return beh.status === 'failed'
            ? { status: 'failed', reason: 'mock_fail', summary: 'failed', bindingPatch: binding }
            : {
                status: 'completed',
                reportText:
                  beh.reportText ??
                  `BLIND_ANS_${rd.memberId}_${ctx.runId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
                summary: `ans-${rd.memberId}`,
                bindingPatch: binding,
              };
        },
        stop: async () => null,
      };
      return handle;
    },
  });

  const map = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
    ['hermes-acp', makeAdapter('hermes-acp')],
  ]);
  const drivers: DriverRegistryPort = {
    getAdapter: (id) => map.get(id)!,
    hasAdapter: (id) => map.has(id),
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: {
        adapter: id,
        role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
        stop: 'process',
        inlinePeer: id !== 'codex-gpt',
        resumeSession: id !== 'hermes-acp',
        supportsImages: id === 'agy-acp',
        supportsWorktree: true,
        memoryIsolation: id === 'hermes-acp' ? 'session_rules' : 'none',
        defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
      },
    }),
    disposeAll: async () => {},
  };
  return { drivers, calls };
}

test('W4-I4：A/B 隔离持久盲审 seed（AGY+Codex，外部视图隐藏锚点）→ 完整广播 → self_only 同席增量复核（零他席/零同伴通信/原席续聊）', async () => {
  const dir = makeTempDir('ovsr-w4-selfonly-ok-');
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const storeRef = { current: store };
  const { drivers, calls } = makeDriversRecorder(worktreesDir, storeRef, (_ctx, memberId) => ({
    reportText: `SECRET_SELF_REPORT_${memberId}_UNIQUE\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
  }));

  const engine = new CaseEngine({
    instanceId: 'sc-w4-so',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir,
    probeWorkspaceFn: async (cwd) => ({
      cwd,
      checkoutRoot: cwd,
      checkoutKey: `dir:${cwd}`,
      repoKey: `dir:${cwd}`,
      cwdRel: '.',
      gitState: 'non_git',
    }),
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-so-start',
        template: 'consult',
        brief: '请独立评估架构方案 A/B',
        projectPath: repoDir,
        independentReview: true,
        peerMode: 'inline',
        members: [
          { id: 'r_agy', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['r_gpt'], canHandover: ['r_gpt'] },
          { id: 'r_gpt', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', canAsk: ['r_agy'] },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const agySeedCall = calls.find((c) => c.memberId === 'r_agy')!;
    const gptSeedCall = calls.find((c) => c.memberId === 'r_gpt')!;
    assert.equal(agySeedCall.isolatedBlindSeed, true);
    assert.equal(agySeedCall.keepSessionDir, true);
    assert.equal(agySeedCall.resumeSessionId, undefined);
    assert.equal(agySeedCall.peerMcpActive, false);

    assert.equal(gptSeedCall.isolatedBlindSeed, true);
    assert.equal(gptSeedCall.ephemeral, false);
    assert.equal(gptSeedCall.threadId, undefined);
    assert.equal(gptSeedCall.threadTitleKind, 'blind_placeholder');

    const extAgyRun = store.queryRunDetail(agySeedCall.runId, 'external')!;
    const extGptRun = store.queryRunDetail(gptSeedCall.runId, 'external')!;
    assert.equal(extAgyRun.binding['acpSessionId'], undefined, '外部视图严禁泄露隔离 seed acpSessionId');
    assert.equal(extAgyRun.binding['geminiDir'], undefined, '外部视图严禁泄露隔离 seed geminiDir');
    assert.equal(extAgyRun.sessionKey, null, '外部视图严禁泄露隔离 seed sessionKey');
    assert.equal(extGptRun.binding['threadId'], undefined, '外部视图严禁泄露隔离 seed threadId');
    assert.equal(extGptRun.sessionKey, null);

    // 独立盲审齐卷后 consult 自动完成广播并停靠 waiting
    const revAfterPub = store.queryCaseStatus(started.caseId)!.revision;
    const soRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-so-followup',
        caseId: started.caseId,
        expectedRevision: revAfterPub,
        historyScope: 'self_only',
        targetMembers: ['r_agy', 'r_gpt'],
        message: '仅基于你原审视角增量复核边界条件 Z',
      },
    })) as { accepted: boolean };
    assert.equal(soRes.accepted, true);
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting' && calls.length === 4);

    const agyFollowCall = calls.filter((c) => c.memberId === 'r_agy')[1]!;
    const gptFollowCall = calls.filter((c) => c.memberId === 'r_gpt')[1]!;

    const internalAgySeed = store.queryRunDetail(agySeedCall.runId, 'internal_gather')!;
    const internalGptSeed = store.queryRunDetail(gptSeedCall.runId, 'internal_gather')!;
    assert.equal(agyFollowCall.resumeSessionId, internalAgySeed.binding['acpSessionId']);
    assert.equal(agyFollowCall.sessionDir, internalAgySeed.binding['geminiDir']);
    assert.equal(agyFollowCall.peerMcpActive, false, 'self_only 严禁开放轮内同伴通信');
    assert.equal(agyFollowCall.prompt.includes('SECRET_SELF_REPORT_r_gpt_UNIQUE'), false, 'self_only 严禁注入他席答卷');
    assert.equal(agyFollowCall.prompt.includes('ask_peer'), false, 'self_only 严禁暴露 ask_peer');
    assert.equal(agyFollowCall.prompt.includes('handover'), false, 'self_only 严禁暴露 handover');
    assert.ok(agyFollowCall.prompt.includes('仅基于你原审视角增量复核边界条件 Z'));

    assert.equal(gptFollowCall.threadId, internalGptSeed.binding['threadId']);
    assert.equal(gptFollowCall.ephemeral, false);
    assert.equal(gptFollowCall.prompt.includes('SECRET_SELF_REPORT_r_agy_UNIQUE'), false, 'self_only 严禁注入他席答卷');
    assert.equal(gptFollowCall.prompt.includes('ask_peer'), false);
    assert.ok(gptFollowCall.prompt.includes('仅基于你原审视角增量复核边界条件 Z'));

    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'waiting');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W4-I5：self_only 全部 5 类 Fail-Closed 拒链（局部公开、缺卷补跑强制 ephemeral、重跑替代、公开历史污染、不支持驱动与断链绝不冷启）', async () => {
  const dir = makeTempDir('ovsr-w4-selfonly-fail-');
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const storeRef = { current: store };
  let failMemberOnce: string | null = 'r2';

  const { drivers, calls } = makeDriversRecorder(worktreesDir, storeRef, (_ctx, memberId) => {
    if (failMemberOnce && memberId === failMemberOnce) {
      failMemberOnce = null;
      return { status: 'failed' };
    }
    return {
      reportText: `REPLY_${memberId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
    };
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w4-so-fail',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir,
    probeWorkspaceFn: async (cwd) => ({
      cwd,
      checkoutRoot: cwd,
      checkoutKey: `dir:${cwd}`,
      repoKey: `dir:${cwd}`,
      cwdRel: '.',
      gitState: 'non_git',
    }),
  });

  try {
    const cPartial = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-so-partial-start',
        template: 'consult',
        brief: '局部公开盲审测试',
        projectPath: repoDir,
        independentReview: true,
        members: [
          { id: 'r1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'r2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cPartial.caseId)?.state === 'waiting');
    // 拒链 ①：未广播盲审停靠态（r1 成功、r2 失败，尚未 publish）严禁 self_only
    const revP1 = store.queryCaseStatus(cPartial.caseId)!.revision;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-so-unpub-try',
            caseId: cPartial.caseId,
            expectedRevision: revP1,
            historyScope: 'self_only',
            targetMembers: ['r1'],
            message: '未广播前企图 self_only',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'self_only_blind_unpublished',
    );
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-so-partial-pub',
        caseId: cPartial.caseId,
        expectedRevision: revP1,
        next: 'publish',
      },
    });
    const revP2 = store.queryCaseStatus(cPartial.caseId)!.revision;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-so-partial-try',
            caseId: cPartial.caseId,
            expectedRevision: revP2,
            historyScope: 'self_only',
            targetMembers: ['r1'],
            message: '局部公开后企图 self_only',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'self_only_partial_broadcast',
    );

    failMemberOnce = 'r2';
    const cRefill = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-so-refill-start',
        template: 'consult',
        brief: '原Q补卷测试',
        projectPath: repoDir,
        independentReview: true,
        members: [
          { id: 'r1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'r2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cRefill.caseId)?.state === 'waiting');
    const callsBeforeRefill = calls.length;
    const revRefill1 = store.queryCaseStatus(cRefill.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-so-refill-run',
        caseId: cRefill.caseId,
        expectedRevision: revRefill1,
        next: 'continue',
        targetMembers: ['r2'],
      },
    });
    await waitUntil(() => store.queryCaseStatus(cRefill.caseId)?.state === 'waiting' && calls.length > callsBeforeRefill);
    const refillCall = calls[calls.length - 1]!;
    assert.equal(refillCall.memberId, 'r2');
    assert.equal(refillCall.ephemeral, true, '盲审原 Q 缺卷补跑仍强制临时隔离 ephemeral=true');

    // 补卷完成后齐卷自动广播，r2 因补卷强制 ephemeral 无有效 isolated_seed
    const revRefill3 = store.queryCaseStatus(cRefill.caseId)!.revision;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-so-refill-r2',
            caseId: cRefill.caseId,
            expectedRevision: revRefill3,
            historyScope: 'self_only',
            targetMembers: ['r2'],
            message: '补跑临时席企图 self_only',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        (err.reason === 'self_only_seed_superseded' || err.reason === 'self_only_seed_chain_broken'),
    );

    const cFull = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-so-full-start',
        template: 'consult',
        brief: '全员盲审拒链测试',
        projectPath: repoDir,
        independentReview: true,
        members: [
          { id: 'r_agy', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'r_gpt', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
          { id: 'r_hermes', role: 'peer', workerId: 'hermes-acp', adapter: 'hermes-acp' },
        ],
      },
    })) as { caseId: string };
    // 全员齐卷后 consult 自动完成完整广播并停靠 waiting
    await waitUntil(() => store.queryCaseStatus(cFull.caseId)?.state === 'waiting');
    const revF2 = store.queryCaseStatus(cFull.caseId)!.revision;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-so-hermes',
            caseId: cFull.caseId,
            expectedRevision: revF2,
            historyScope: 'self_only',
            targetMembers: ['r_hermes'],
            message: 'hermes 企图 self_only',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'self_only_adapter_unsupported',
    );

    const agySeedRun = store
      .queryCaseDetailAllPosts(cFull.caseId, { viewer: 'internal_gather' })!
      .runs.find((r) => r.memberId === 'r_agy')!;
    const agySeedDetail = store.queryRunDetail(agySeedRun.runId, 'internal_gather')!;
    const geminiDir = String(agySeedDetail.binding['geminiDir']);
    fs.rmSync(geminiDir, { recursive: true, force: true });

    const callsBeforeBroken = calls.length;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-so-broken-agy',
        caseId: cFull.caseId,
        expectedRevision: revF2,
        historyScope: 'self_only',
        targetMembers: ['r_agy'],
        message: '断链 AGY 绝不可冷启',
      },
    });
    await waitUntil(() => store.queryCaseStatus(cFull.caseId)?.state === 'waiting');
    assert.equal(calls.length, callsBeforeBroken, '原隔离持久 seed 会话链已断时严禁静默冷启调用驱动');
    const brokenAgyRun = store
      .queryCaseDetailAllPosts(cFull.caseId, { viewer: 'internal_gather' })!
      .runs.filter((r) => r.memberId === 'r_agy')[1]!;
    assert.equal(brokenAgyRun.status, 'blocked');
    assert.equal(brokenAgyRun.reason, 'self_only_seed_chain_broken');

    const revF3 = store.queryCaseStatus(cFull.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-so-pollute-gpt',
        caseId: cFull.caseId,
        expectedRevision: revF3,
        next: 'continue',
        targetMembers: ['r_gpt'],
        message: '公开续谈已阅读全部广播历史',
        messageScope: 'public',
      },
    });
    await waitUntil(() => store.queryCaseStatus(cFull.caseId)?.state === 'waiting');

    const revF4 = store.queryCaseStatus(cFull.caseId)!.revision;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-so-after-pollute',
            caseId: cFull.caseId,
            expectedRevision: revF4,
            historyScope: 'self_only',
            targetMembers: ['r_gpt'],
            message: '公开污染后再企图 self_only',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'self_only_public_history_polluted',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
