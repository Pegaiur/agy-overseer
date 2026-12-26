// tests/support/gate3-harness.ts — Gate 3 多成员协作集成测试轻薄共享环境辅助（保持内聚、无多余开关）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DriverRunOutcomePort,
  DriverStartContextPort,
  PartialDriverCapabilities,
  WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, realpathSafe } from '@ovsr/platform';
import { openStore, type StoreHandle } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  type FakeRunController,
  type FakeRunScript,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

export interface CapturedGate3Run {
  readonly ctrl: FakeRunController;
  readonly ctx: DriverStartContextPort;
}

export interface SetupGate3EnvOptions {
  readonly prefix: string;
  readonly realpathTempDir?: boolean;
  readonly capabilities?: PartialDriverCapabilities;
  readonly defaultScript?: FakeRunScript;
  readonly extraDrivers?: (reg: DriverRegistry) => void;
  readonly peerServerPort?: number;
  readonly probeWorkspaceFn?: (cwd: string) => Promise<WorkspaceProbeResult>;
}

export interface Gate3TestEnv {
  readonly dir: string;
  readonly repoDir: string;
  readonly store: StoreHandle;
  readonly fake: ReturnType<typeof createFakeDriver>;
  readonly drivers: DriverRegistry;
  readonly controllers: Map<string, CapturedGate3Run>;
  readonly startedList: CapturedGate3Run[];
  readonly enqueueScript: (script: FakeRunScript) => void;
  readonly enqueueForMember: (memberId: string, script: FakeRunScript) => void;
  readonly settleRun: (runId: string, outcome: DriverRunOutcomePort) => void;
  readonly engine: CaseEngine;
  readonly service: SidecarService;
  readonly cleanup: () => Promise<void>;
}

export function makeGate3TempDir(prefix: string, useRealpath = false): string {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return useRealpath ? realpathSafe(raw) : raw;
}

export async function waitUntilCondition(
  pred: () => boolean,
  timeoutMs = 6_000,
  msg = '等待超时',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(msg);
}

export function makeFakeMember(
  id: string,
  role: 'author' | 'reviewer' | 'advisor' | 'peer' | 'participant' | 'worker',
  access: 'read' | 'write',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, role, profile: 'fake', adapter: 'fake', access, ...extra };
}

export async function setupGate3Env(options: SetupGate3EnvOptions): Promise<Gate3TestEnv> {
  const dir = makeGate3TempDir(options.prefix, options.realpathTempDir === true);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const controllers = new Map<string, CapturedGate3Run>();
  const startedList: CapturedGate3Run[] = [];
  const scriptQueue: FakeRunScript[] = [];
  const memberQueues = new Map<string, FakeRunScript[]>();

  const fake = createFakeDriver({
    id: 'fake',
    capabilities: {
      stop: 'process',
      inlinePeer: true,
      resumeSession: true,
      ...options.capabilities,
    },
    onStart: async (ctrl, ctx) => {
      const cap = { ctrl, ctx };
      controllers.set(ctx.runId, cap);
      startedList.push(cap);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      const mq = memberQueues.get(ctx.memberId);
      const script =
        (mq && mq.length > 0 ? mq.shift() : undefined) ??
        scriptQueue.shift() ??
        options.defaultScript ?? { autoSettle: false };
      if (script.autoSettle && script.outcome) {
        const out = script.outcome;
        const finish = () => {
          if (!ctrl.settled) ctrl.settle(out);
        };
        if (script.settleDelayMs && script.settleDelayMs > 0) {
          setTimeout(finish, script.settleDelayMs);
        } else {
          setImmediate(finish);
        }
      }
    },
  });

  const enqueueScript = (script: FakeRunScript): void => {
    scriptQueue.push(script);
  };
  const enqueueForMember = (memberId: string, script: FakeRunScript): void => {
    const list = memberQueues.get(memberId) ?? [];
    list.push(script);
    memberQueues.set(memberId, list);
  };
  const settleRun = (runId: string, outcome: DriverRunOutcomePort): void => {
    const cap = controllers.get(runId);
    assert.ok(cap, `找不到控制器：${runId}`);
    cap.ctrl.settle(outcome);
  };

  const drivers = new DriverRegistry().registerAdapter(fake);
  if (options.extraDrivers) options.extraDrivers(drivers);
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: `sc-${options.prefix}`,
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });
  if (options.peerServerPort !== undefined) {
    engine.setPeerServerEndpoint({
      port: options.peerServerPort,
      mcpEntryPath: process.execPath,
      profile: 'next',
    });
  }
  const service = new SidecarService({
    engine,
    store,
    drivers,
    probeWorkspaceFn: options.probeWorkspaceFn,
  });
  const cleanup = async (): Promise<void> => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return {
    dir,
    repoDir,
    store,
    fake,
    drivers,
    controllers,
    startedList,
    enqueueScript,
    enqueueForMember,
    settleRun,
    engine,
    service,
    cleanup,
  };
}
