// tests/support/w4-rework-harness.ts — Wave 4 返工集成回归共享轻量夹具（零副作用）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DriverPort,
  DriverRegistryPort,
  DriverRunHandlePort,
  DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

export interface RecordedCall {
  readonly runId: string;
  readonly caseId: string;
  readonly memberId: string;
  readonly adapter: string;
  readonly prompt: string;
  readonly ephemeral?: boolean;
  readonly threadId?: string;
  readonly resumeSessionId?: string;
  readonly sessionDir?: string;
  readonly resumedFromRunId?: string;
}

export type MockDriverHandler = (
  ctx: DriverStartContextPort,
  meta: { readonly caseId: string; readonly memberId: string; readonly adapter: string; readonly prompt: string },
) => {
  readonly status?: 'completed' | 'failed';
  readonly reportText?: string;
  readonly summary?: string;
  readonly delay?: Promise<void>;
};

export async function createW4ReworkHarness(dir: string, handler: MockDriverHandler) {
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const calls: RecordedCall[] = [];
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);

  const makeAdapter = (id: 'agy-acp' | 'codex-gpt' | 'hermes-acp'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: async (ctx) => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const prompt = ctx.rawPrompt ?? ctx.brief ?? '';
      const sessionDir = ctx.sessionDir ?? path.join(worktreesDir, 'agy-sessions', ctx.runId);
      if (id === 'agy-acp') fs.mkdirSync(sessionDir, { recursive: true });
      const resumedFrom =
        typeof ctx.sessionMeta?.['resumedFromRunId'] === 'string'
          ? (ctx.sessionMeta['resumedFromRunId'] as string)
          : undefined;

      calls.push({
        runId: ctx.runId,
        caseId: rd.caseId,
        memberId: rd.memberId,
        adapter: id,
        prompt,
        ephemeral: ctx.ephemeral,
        threadId: ctx.threadId,
        resumeSessionId: ctx.resumeSessionId,
        sessionDir: ctx.sessionDir,
        resumedFromRunId: resumedFrom,
      });

      const out = handler(ctx, { caseId: rd.caseId, memberId: rd.memberId, adapter: id, prompt });
      const binding: Record<string, unknown> = {
        ...(ctx.sessionMeta ?? {}),
        ...(ctx.pendingDeliveryMeta?.deliveredReplyPostIds?.length
          ? { deliveredReplyPostIds: [...ctx.pendingDeliveryMeta.deliveredReplyPostIds] }
          : {}),
        ...(ctx.pendingDeliveryMeta?.deliveredDirectivePostIds?.length
          ? { deliveredDirectivePostIds: [...ctx.pendingDeliveryMeta.deliveredDirectivePostIds] }
          : {}),
        ...(ctx.pendingDeliveryMeta?.deliveredSourceKeys?.length
          ? { deliveredSourceKeys: [...ctx.pendingDeliveryMeta.deliveredSourceKeys] }
          : {}),
      };
      if (id === 'agy-acp') {
        binding['acpSessionId'] = ctx.resumeSessionId ?? `acp-${rd.memberId}-${ctx.runId}`;
        binding['geminiDir'] = sessionDir;
      } else if (id === 'codex-gpt') {
        binding['threadId'] = ctx.threadId ?? `thr-${rd.memberId}-${ctx.runId}`;
        binding['turnId'] = `turn-${ctx.runId}`;
        binding['ephemeral'] = ctx.ephemeral === true;
      }

      const handle: DriverRunHandlePort = {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        wait: async () => {
          await ctx.hooks?.onStarted?.({ activityText: 'running', binding });
          if (out.delay) await out.delay;
          if (out.status === 'failed') {
            return { status: 'failed', reason: 'mock_fail', summary: 'failed', bindingPatch: binding };
          }
          return {
            status: 'completed',
            reportText: out.reportText ?? `OK_${rd.memberId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
            summary: out.summary ?? `ok-${rd.memberId}`,
            bindingPatch: binding,
          };
        },
        stop: async () => null,
      };
      return handle;
    },
  });

  const adapterMap = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
    ['hermes-acp', makeAdapter('hermes-acp')],
  ]);
  const drivers: DriverRegistryPort = {
    getAdapter: (id) => adapterMap.get(id)!,
    hasAdapter: (id) => adapterMap.has(id),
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

  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: 'sc-w4-rework',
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

  return { dbPath, repoDir, runsDir, worktreesDir, calls, store, engine, service };
}
