// tests/integration/cross-repo-review-regressions.test.ts — Wave 2 盲审阻断项（P1-2 / P1-3 / P1-4）回归测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  STATIC_DRIVER_CAPABILITIES,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import {
  DriverRegistry,
  createWorktreeManager,
  resolveDriverTargetCheckout,
  type DriverAdapter,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil timed out');
}

test('Wave 2 盲审回归（P1-2 / P1-3 / P1-4）：探测失败禁向上回溯、reuse 省略路径与显式根幂等冲突、首尾空格 workspaceId 仍强检 worktree', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w22-review-reg-'));
  const repoDir = path.join(dir, 'repo');
  const subDir = path.join(repoDir, 'packages', 'sub-a');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'init'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@e.com'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'T'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { windowsHide: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const wtMgr = createWorktreeManager({ baseTempDir: path.join(dir, 'wt') });
  let agySupportsWt = true;
  const fakeAgy: DriverAdapter = {
    id: 'agy-acp',
    label: 'agy-acp-test',
    transport: 'acp',
    implemented: true,
    capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'] },
    async probe() {
      return {
        adapter: 'agy-acp',
        available: true,
        capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'], supportsWorktree: agySupportsWt },
      };
    },
    async start(ctx) {
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: true,
        async stop() { return null; },
        async wait() {
          ctx.hooks?.onStarted?.({ binding: { acpSessionId: `s-${ctx.runId}` } });
          return { status: 'completed', reason: 'end_turn', reportText: 'ok', endTurnReceived: true };
        },
      };
    },
  };
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);
  const engine = new CaseEngine({
    instanceId: 'sc-w22-reg',
    store,
    drivers,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({ engine, store, drivers, worktreeManager: wtMgr });

  try {
    // 1. P1-2：probe 失败（路径不存在导致非明确 non_git）绝不可按 cwdRel 向上回溯至外层来源仓
    const missingNested = path.join(repoDir, 'does-not-exist-nested');
    const resolved = await resolveDriverTargetCheckout({
      context: {
        runId: 'run-p12',
        instanceId: 'sc-1',
        caseId: 'c-1',
        segment: 1,
        memberId: 'm1',
        role: 'worker',
        adapter: 'agy-acp',
        purpose: 'research',
        access: 'read',
        brief: 'probe fail',
        ephemeralTriState: 'unspecified',
        cwd: missingNested,
        cwdRel: 'does-not-exist-nested',
        sourceRunId: 'run-src-1',
      },
      workspaceDir: missingNested,
      platform: process.platform,
    });
    assert.notEqual(
      resolved.targetCheckoutRoot.toLowerCase(),
      repoDir.toLowerCase(),
      '探测失败/unknown 时严禁按 cwdRel 回溯到外层仓库根',
    );

    // 创建带 lifecycle.cwdRel='packages/sub-a' 的 worktree
    const created = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p13-seed-wt',
        profile: 'agy-expert',
        purpose: 'implement',
        brief: 'seed wt',
        projectPath: subDir,
        workspace: { mode: 'worktree' },
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(created.runId)?.status === 'completed');
    const wsId = store.queryRunDetail(created.runId, 'internal_gather')!.workspaceId!;
    const ws = store.queryWorkspace(wsId)!;

    // 2. P1-3：省略路径复挂（生效 packages/sub-a）vs 同号改传显式 worktree 根（生效 .）必须报 REQUEST_CONFLICT
    const omitRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p13-reuse-conflict',
        brief: 'reuse consult',
        workspace: { mode: 'reuse', workspaceId: wsId },
        members: [{ id: 'a1', role: 'advisor', profile: 'agy-expert' }],
      },
    })) as { caseId: string };
    const replayRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p13-reuse-conflict',
        brief: 'reuse consult',
        workspace: { mode: 'reuse', workspaceId: wsId },
        members: [{ id: 'a1', role: 'advisor', profile: 'agy-expert' }],
      },
    })) as { caseId: string; replayed: boolean };
    assert.equal(replayRes.replayed, true);
    assert.equal(replayRes.caseId, omitRes.caseId);

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-p13-reuse-conflict',
            brief: 'reuse consult',
            projectPath: ws.checkoutRoot,
            workspace: { mode: 'reuse', workspaceId: wsId },
            members: [{ id: 'a1', role: 'advisor', profile: 'agy-expert' }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      '省略路径复挂与显式传工作树根生效 cwdRel 不同，同 requestId 必须报 REQUEST_CONFLICT',
    );
    await waitUntil(() => store.queryCaseStatus(omitRes.caseId)?.state === 'waiting');

    // 3. P1-4：首尾带空格的 workspaceId 仍须命中 worktree 强检并拒绝 supportsWorktree=false 槽位（dispatch 与 case 写席均强检）
    agySupportsWt = false;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p14-padded-wsid-dispatch',
            brief: 'padded wsid dispatch',
            profile: 'agy-expert',
            workspace: { mode: 'reuse', workspaceId: `  ${wsId}  ` },
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
      'dispatch 带首尾空格的 workspaceId 绝不可绕过槽位 supportsWorktree 强检',
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-p14-padded-wsid',
            brief: 'padded wsid',
            workspace: { mode: 'reuse', workspaceId: `  ${wsId}  ` },
            members: [{ id: 'a1', role: 'advisor', access: 'write', profile: 'agy-expert' }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
      'case 带首尾空格的 workspaceId 绝不可绕过写席 supportsWorktree 强检',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
