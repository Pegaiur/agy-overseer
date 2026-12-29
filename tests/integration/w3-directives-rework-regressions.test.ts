// tests/integration/w3-directives-rework-regressions.test.ts — W3 冷启 ask_return 零越界继承 turn 私有指令回归（V6 step 迁移）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  DriverPort,
  DriverRegistryPort,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

function makeFakeDrivers(
  onStart: (ctx: DriverStartContextPort) => DriverRunHandlePort | Promise<DriverRunHandlePort>,
): DriverRegistryPort {
  const baseCaps = {
    stop: 'process' as const,
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none' as const,
    defaultMemoryScope: null,
  };
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt' | 'hermes-acp'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: (ctx) => Promise.resolve(onStart(ctx)),
  });
  const map = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
    ['hermes-acp', makeAdapter('hermes-acp')],
  ]);
  return {
    getAdapter: (id) => map.get(id)!,
    hasAdapter: (id) => map.has(id),
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: {
        ...baseCaps,
        adapter: id,
        role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
        memoryIsolation: id === 'hermes-acp' ? 'session_rules' : 'none',
        defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
      },
    }),
    disposeAll: async () => {},
  };
}

function makeBindingWithDelivered(
  base: Record<string, unknown>,
  ctx: DriverStartContextPort,
): Record<string, unknown> {
  const meta = ctx.pendingDeliveryMeta;
  return {
    ...base,
    ...(meta?.deliveredReplyPostIds?.length ? { deliveredReplyPostIds: [...meta.deliveredReplyPostIds] } : {}),
    ...(meta?.deliveredDirectivePostIds?.length
      ? { deliveredDirectivePostIds: [...meta.deliveredDirectivePostIds] }
      : {}),
    ...(meta?.deliveredEntryPaths ? { deliveredEntryPaths: [...meta.deliveredEntryPaths] } : {}),
    ...(typeof meta?.deliveredPeerGuide === 'boolean' ? { deliveredPeerGuide: meta.deliveredPeerGuide } : {}),
  };
}

test('W3-R2（P1#2）：非连续冷启驱动（hermes-acp）经 answer_human 收到 turn 私有指令后，自动 ask_return 严禁越界继承并重投', async () => {
  const dir = makeTempDir('ovsr-w3-askret-');
  const projDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  let directStepPrompt = '';
  let askReturnPrompt = '';
  let askReturnRunId = '';

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
    if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via !== 'ask_return') {
      directStepPrompt = ctx.rawPrompt ?? '';
    }
    if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via === 'ask_return') {
      askReturnPrompt = ctx.rawPrompt ?? '';
      askReturnRunId = ctx.runId;
    }
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: true,
      stop: async () => null,
      wait: async (): Promise<DriverRunOutcomePort> => {
        await ctx.hooks?.onStarted?.({
          activityText: 'started',
          binding: makeBindingWithDelivered({}, ctx),
        });
        if (ctx.segment === 1 && ctx.memberId === 'c1') {
          return {
            status: 'completed',
            reportText: '首轮请人类定向。\n```ovsr-action\n{"action":"ask_human","question":"请指示细节"}\n```',
          };
        }
        if (ctx.segment === 1) {
          return { status: 'completed', reportText: '首轮完成\n```ovsr-action\n{"action":"complete"}\n```' };
        }
        if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via !== 'ask_return') {
          return {
            status: 'completed',
            reportText: '先问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"核实字段"}\n```',
          };
        }
        if (ctx.memberId === 'adv') {
          return { status: 'completed', reportText: '顾问答复：字段安全。' };
        }
        return { status: 'completed', reportText: '返航收尾\n```ovsr-action\n{"action":"complete"}\n```' };
      },
    };
  });

  const engine = new CaseEngine({ instanceId: 'inst-w3-r2', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-ar-start',
        blind: false,
        maxRuns: 10,
        projectPath: projDir,
        brief: '冷启 ask_return 隔离回归',
        members: [
          { id: 'c1', role: 'peer', profile: 'hermes-acp', adapter: 'hermes-acp', purpose: 'consult', access: 'read', canAsk: ['adv'], inlinePeer: false },
          { id: 'adv', role: 'advisor', profile: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'ask_human');

    // answer_human 自动映射为 turn 作用域（仅投递给直接预留的 c1 首 Run）
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-ar-step',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        message: '仅限本轮的私有定向指令',
      },
    });

    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting';
    });

    assert.ok(directStepPrompt.includes('仅限本轮的私有定向指令'), 'step(answer_human) 直接预留的首 Run 必须收到 turn 指令');
    assert.ok(askReturnRunId.length > 0, '必须触发自动 ask_return');
    const retRun = store.queryRunDetail(askReturnRunId, 'internal_gather')!;
    assert.equal(retRun.input['directivePostId'], undefined, '自动预留的 ask_return 不得继承原 Run 的 directivePostId');
    assert.equal(
      askReturnPrompt.includes('仅限本轮的私有定向指令'),
      false,
      '冷启 ask_return 严禁越界重复投递 turn 私有指令',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
