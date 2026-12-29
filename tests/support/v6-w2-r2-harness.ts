// tests/support/v6-w2-r2-harness.ts — V6 Wave 2 二审端到端回归测试公共夹具

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DriverStartContextPort } from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver, createWorktreeManager } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';

export async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export interface MockTurnOutcome {
  readonly status?: 'completed' | 'failed';
  readonly reportText?: string;
  readonly acpSessionId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly waitBeforeSettle?: Promise<void>;
  readonly onStarted?: (ctx: DriverStartContextPort) => void;
}

export async function createR2Harness(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  const dbPath = path.join(dir, 'overseer.sqlite');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  const agyContexts: DriverStartContextPort[] = [];
  const codexContexts: DriverStartContextPort[] = [];
  const hermesContexts: DriverStartContextPort[] = [];
  let agyHandler: ((ctx: DriverStartContextPort) => MockTurnOutcome | Promise<MockTurnOutcome>) | null = null;
  const agyQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome | Promise<MockTurnOutcome>> = [];
  const codexQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome | Promise<MockTurnOutcome>> = [];
  const hermesQueue: Array<(ctx: DriverStartContextPort) => MockTurnOutcome | Promise<MockTurnOutcome>> = [];
  let turnSeq = 0;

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
        const fn = agyHandler ?? agyQueue.shift();
        const res = fn ? await fn(ctx) : { status: 'completed' as const, reportText: `AGY_${ctx.memberId}` };
        const sid = res.acpSessionId ?? ctx.resumeSessionId ?? `acp-${ctx.memberId}-${ctx.runId}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: sid,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        res.onStarted?.(ctx);
        if (res.waitBeforeSettle) await res.waitBeforeSettle;
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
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
      onStart: async (ctrl, ctx) => {
        codexContexts.push(ctx);
        const fn = codexQueue.shift();
        const res = fn ? await fn(ctx) : { status: 'completed' as const, reportText: `CODEX_${ctx.memberId}` };
        turnSeq += 1;
        const tid = ctx.ephemeral ? undefined : (res.threadId ?? ctx.threadId ?? `thr-${ctx.runId}`);
        const turnId = res.turnId ?? `turn-${turnSeq}`;
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          ...(tid ? { threadId: tid } : {}),
          turnId,
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding, turnId });
        await ctrl.triggerStarted({ binding });
        res.onStarted?.(ctx);
        if (res.waitBeforeSettle) await res.waitBeforeSettle;
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
          bindingPatch: binding,
        });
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
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        hermesContexts.push(ctx);
        const fn = hermesQueue.shift();
        const res = fn ? await fn(ctx) : { status: 'completed' as const, reportText: `HERMES_${ctx.memberId}` };
        const binding: Record<string, unknown> = {
          ...(ctx.sessionMeta ?? {}),
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        res.onStarted?.(ctx);
        if (res.waitBeforeSettle) await res.waitBeforeSettle;
        const status = res.status ?? 'completed';
        ctrl.settle({
          status,
          reportText: res.reportText,
          endTurnReceived: status === 'completed',
          bindingPatch: binding,
        });
      },
    }),
  );

  const worktreeManager = createWorktreeManager({ baseTempDir: worktreesDir });
  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'inst-v6-r2',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreesDir,
    worktreeManager,
  });
  engine.setPeerServerEndpoint({ port: 41996, mcpEntryPath: 'fake-peer-mcp.mjs', profile: 'next' });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
    worktreeManager,
    runsDir,
  });

  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    repoDir,
    store,
    service,
    agyContexts,
    codexContexts,
    hermesContexts,
    agyQueue,
    codexQueue,
    hermesQueue,
    setAgyHandler: (h: typeof agyHandler) => {
      agyHandler = h;
    },
    cleanup,
  };
}
