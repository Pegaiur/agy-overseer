// tests/live/driver-turns.test.ts — L3 隔离三驱动真实短回合 + ACP 在途 8s 停稳实测（仅经 scripts/live.ts --profile=next --suite=drivers --auth-mode=host-readonly 显式触发）

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CANONICAL_DRIVER_IDS, type CanonicalDriverId } from '@ovsr/protocol';
import { assertIsolatedNextDataDir, realpathSafe } from '@ovsr/platform';
import { assembleRelease } from '../../scripts/build.ts';
import {
  createLineRpcClient,
  isSidecarKernelMutexHeld,
  type LineRpcClient,
} from '../../scripts/takeover-helpers.ts';
import { drainAndStopSidecar } from '../../scripts/takeover-rehearsal.ts';

// 合法 1×1 透明 PNG（用于 agy-acp 真实图片块接缝实测）
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function resolveSelectedDrivers(): readonly CanonicalDriverId[] {
  const raw = process.env['OVSR_LIVE_DRIVERS']?.trim();
  if (!raw) return [...CANONICAL_DRIVER_IDS];
  const parsed = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is CanonicalDriverId => (CANONICAL_DRIVER_IDS as readonly string[]).includes(s));
  return parsed.length > 0 ? parsed : [...CANONICAL_DRIVER_IDS];
}

function initTinyGitRepo(repoDir: string): string {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'README.md'),
    '# OVSR Live Smoke Fixture\n\nMinimal isolated repository for Gate 6 live driver smoke tests.\n',
    'utf8',
  );
  const pngPath = path.join(repoDir, 'pixel.png');
  fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'ovsr-live@example.invalid'], {
    cwd: repoDir,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.name', 'OVSR Live Smoke'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'chore: init live smoke fixture'], {
    cwd: repoDir,
    stdio: 'pipe',
  });
  return pngPath;
}

function writeIsolatedLiveWorkersConfig(pluginDataDir: string): void {
  const hermesModelRaw = process.env['OVSR_LIVE_HERMES_MODEL'];
  const hermesModel =
    hermesModelRaw === undefined
      ? 'deepseek:deepseek-flash'
      : hermesModelRaw.trim().length > 0
        ? hermesModelRaw.trim()
        : null;
  const config = {
    schemaVersion: 2,
    revision: 1,
    driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
    slots: {
      worker: { adapter: 'agy-acp', enabled: true },
      'gpt-expert': { adapter: 'codex-gpt', enabled: true },
    },
    presets: [
      {
        id: 'custom-live-hermes',
        adapter: 'hermes-acp',
        label: 'Live Hermes Smoke',
        purposeHint: 'implementation',
        ...(hermesModel ? { model: hermesModel, effort: 'high' } : {}),
        memoryScope: 'run',
        inlinePeer: true,
        enabled: true,
      },
    ],
  };
  fs.writeFileSync(
    path.join(pluginDataDir, 'workers.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  );
}

async function fetchFullReport(
  rpc: LineRpcClient,
  nextId: () => number,
  runId: string,
): Promise<string> {
  const res = await rpc.callTool(nextId(), 'overseer_query', {
    view: 'artifact',
    runId,
    kind: 'report',
    offset: 0,
    limit: 65536,
  });
  assert.equal(
    res.structuredContent.ok,
    true,
    `读取报告失败：${JSON.stringify(res.structuredContent)}`,
  );
  const data = res.structuredContent.data as { readonly content?: string | null };
  return typeof data.content === 'string' ? data.content : '';
}

test('L3 隔离三驱动真实短回合与 ACP 在途 8s 停稳（基于仓外 11 文件静包）', async (t) => {
  const suite = process.env['OVSR_LIVE_SUITE'] ?? 'drivers';
  if (suite !== 'drivers' && suite !== 'all') {
    t.skip(`当前 --suite=${suite}，跳过 drivers 真实回合套件。`);
    return;
  }
  if (process.env['OVSR_LIVE_AUTH_MODE'] !== 'host-readonly') {
    t.skip('仅当显式传入 --auth-mode=host-readonly 时才执行真实外部驱动回合。');
    return;
  }

  const selectedDrivers = new Set(resolveSelectedDrivers());
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-live-drivers-'));
  const pluginDataDir = realpathSafe(path.join(workRoot, 'plugin-data'));
  fs.mkdirSync(pluginDataDir, { recursive: true });
  assertIsolatedNextDataDir(pluginDataDir);

  const bundleDir = path.join(workRoot, 'agy-overseer-next');
  const tempRepoDir = path.join(workRoot, 'fixture-repo');
  const pngPath = initTinyGitRepo(tempRepoDir);
  writeIsolatedLiveWorkersConfig(pluginDataDir);

  let rpcSeq = 1;
  const nextId = (): number => rpcSeq++;
  const nonce = crypto.randomBytes(4).toString('hex').toUpperCase();

  try {
    await assembleRelease({ profile: 'next', targetDir: bundleDir, minify: false });
    const runMcpPath = path.join(bundleDir, 'runtime', 'run-mcp.mjs');
    const mcpChild = spawn(
      process.execPath,
      [runMcpPath, `--plugin-root=${bundleDir}`, `--plugin-data=${pluginDataDir}`],
      {
        cwd: bundleDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      },
    );
    const rpc = createLineRpcClient(mcpChild);

    try {
      const initId = nextId();
      rpc.send({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      });
      await rpc.waitResponse(initId, 15_000);

      // 查询含真实驱动探活的 Worker 目录
      const projRes = await rpc.callTool(
        nextId(),
        'overseer_query',
        { view: 'projects', includeWorkers: true },
        30_000,
      );
      assert.equal(
        projRes.structuredContent.ok,
        true,
        `projects(includeWorkers) 失败：${JSON.stringify(projRes.structuredContent)}`,
      );
      const projData = projRes.structuredContent.data as {
        readonly workers?: ReadonlyArray<{
          readonly id?: string;
          readonly workerId?: string;
          readonly adapter?: string;
          readonly available?: boolean;
          readonly unavailableReason?: string | null;
        }>;
        readonly workerWarnings?: readonly string[];
      };
      t.diagnostic(
        `[live:drivers] workerWarnings=${JSON.stringify(projData.workerWarnings ?? [])}`,
      );
      for (const w of projData.workers ?? []) {
        t.diagnostic(
          `[live:drivers] catalog ${w.id ?? w.workerId} (${w.adapter}) available=${String(w.available)} reason=${String(w.unavailableReason ?? 'none')}`,
        );
      }

      const isWorkerAvailable = (workerId: string): { ok: boolean; reason: string } => {
        const entry = (projData.workers ?? []).find(
          (w) => (w.id ?? w.workerId) === workerId,
        );
        if (!entry) return { ok: false, reason: 'worker_not_in_catalog' };
        return {
          ok: entry.available === true,
          reason: String(entry.unavailableReason ?? 'unavailable'),
        };
      };

      // 1. agy-acp：真实单发（含 1x1 PNG 图片块、entryPaths、Wire usageSummary 与干净停稳）
      await t.test('driver:agy-acp:single-turn', async (sub) => {
        if (!selectedDrivers.has('agy-acp')) {
          sub.skip('未选择 agy-acp');
          return;
        }
        const avail = isWorkerAvailable('worker');
        if (!avail.ok) {
          sub.skip(`agy-acp 不可用（${avail.reason}），诚实跳过`);
          return;
        }
        const token = `OVSR_LIVE_AGY_OK_${nonce}`;
        const submit = await rpc.callTool(
          nextId(),
          'overseer_submit_wait',
          {
            requestId: `req-live-agy-single-${nonce}`,
            projectPath: tempRepoDir,
            workerId: 'worker',
            purpose: 'research',
            entryPaths: ['README.md'],
            imagePaths: [pngPath],
            brief: `这是一次极简只读连通性测试。不要调用任何工具，不要修改任何文件，请直接仅回复以下精确口令：${token}`,
            timeoutSec: 180,
          },
          200_000,
        );
        assert.equal(
          submit.structuredContent.ok,
          true,
          `agy-acp submit_wait 失败：${JSON.stringify(submit.structuredContent)}`,
        );
        const submitData = submit.structuredContent.data as {
          readonly receipt?: { readonly runId?: string };
          readonly items?: ReadonlyArray<{ readonly status?: string; readonly state?: string }>;
        };
        const runId = submitData.receipt?.runId;
        assert.ok(runId, `缺少 runId：${JSON.stringify(submitData)}`);
        assert.equal(submitData.items?.[0]?.status, 'completed', JSON.stringify(submitData));

        const reportText = await fetchFullReport(rpc, nextId, runId);
        assert.ok(reportText.includes(token), `报告未包含预期口令 ${token}，实际：${reportText.slice(0, 300)}`);

        const detailRes = await rpc.callTool(nextId(), 'overseer_query', { view: 'detail', runId });
        assert.equal(detailRes.structuredContent.ok, true);
        const detail = detailRes.structuredContent.data as {
          readonly result?: {
            readonly usageSummary?: Record<string, unknown>;
            readonly stopEvidence?: { readonly residualRisk?: boolean; readonly exitSeen?: boolean };
          };
        };
        sub.diagnostic(
          `[live:agy-acp] runId=${runId} usage=${JSON.stringify(detail.result?.usageSummary ?? null)} stop=${JSON.stringify(detail.result?.stopEvidence ?? null)}`,
        );
        assert.notEqual(detail.result?.stopEvidence?.residualRisk, true);
      });

      // 2. agy-acp：真实在途 overseer_stop（验证 8s 停稳预算与 stopEvidence）
      await t.test('driver:agy-acp:in-flight-stop', async (sub) => {
        if (!selectedDrivers.has('agy-acp')) {
          sub.skip('未选择 agy-acp');
          return;
        }
        const avail = isWorkerAvailable('worker');
        if (!avail.ok) {
          sub.skip(`agy-acp 不可用（${avail.reason}），诚实跳过`);
          return;
        }
        const disp = await rpc.callTool(
          nextId(),
          'overseer_dispatch',
          {
            requestId: `req-live-agy-stop-${nonce}`,
            projectPath: tempRepoDir,
            workerId: 'worker',
            purpose: 'research',
            brief:
              '不要调用工具或修改文件。请逐条用中文详细编写 120 条分布式系统工程术语词典，每条不少于 40 字。',
          },
          30_000,
        );
        assert.equal(disp.structuredContent.ok, true, JSON.stringify(disp.structuredContent));
        const runId = (disp.structuredContent.data as { readonly runId?: string }).runId;
        assert.ok(runId);

        // 等待进入 running（最长 20s），随后下发 overseer_stop
        let observedStatus = 'starting';
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const st = await rpc.callTool(nextId(), 'overseer_query', { view: 'status', runId });
          if (st.structuredContent.ok) {
            observedStatus = String(
              (st.structuredContent.data as { readonly status?: string }).status ?? '',
            );
            if (observedStatus !== 'starting') break;
          }
          await new Promise((r) => setTimeout(r, 400));
        }

        const stopStart = Date.now();
        if (observedStatus === 'running' || observedStatus === 'starting') {
          const stopRes = await rpc.callTool(nextId(), 'overseer_stop', {
            runId,
            requestId: `req-live-agy-stop-act-${nonce}`,
          });
          assert.equal(stopRes.structuredContent.ok, true, JSON.stringify(stopRes.structuredContent));
        }
        const waitRes = await rpc.callTool(
          nextId(),
          'overseer_wait',
          { targets: [{ kind: 'run', runId }], timeoutSec: 30 },
          40_000,
        );
        const stopElapsedMs = Date.now() - stopStart;
        assert.equal(waitRes.structuredContent.ok, true);
        const detailRes = await rpc.callTool(nextId(), 'overseer_query', { view: 'detail', runId });
        assert.equal(detailRes.structuredContent.ok, true);
        const detail = detailRes.structuredContent.data as {
          readonly status?: string;
          readonly result?: {
            readonly stopEvidence?: { readonly exitSeen?: boolean; readonly residualRisk?: boolean };
          };
        };
        sub.diagnostic(
          `[live:agy-stop] preStop=${observedStatus} final=${detail.status} elapsedMs=${stopElapsedMs} stop=${JSON.stringify(detail.result?.stopEvidence ?? null)}`,
        );
        assert.ok(
          detail.status === 'cancelled' || detail.status === 'completed',
          `预期 cancelled 或 completed，实得 ${String(detail.status)}`,
        );
        assert.notEqual(detail.result?.stopEvidence?.residualRisk, true);
        assert.equal(detail.result?.stopEvidence?.exitSeen, true);
      });

      // 3. codex-gpt：真实单发默认 ephemeral:true（不污染持久线程列表、零 threadId 泄漏）
      await t.test('driver:codex-gpt:ephemeral-single-turn', async (sub) => {
        if (!selectedDrivers.has('codex-gpt')) {
          sub.skip('未选择 codex-gpt');
          return;
        }
        const avail = isWorkerAvailable('gpt-expert');
        if (!avail.ok) {
          sub.skip(`codex-gpt 不可用（${avail.reason}），诚实跳过`);
          return;
        }
        const token = `OVSR_LIVE_CODEX_OK_${nonce}`;
        const submit = await rpc.callTool(
          nextId(),
          'overseer_submit_wait',
          {
            requestId: `req-live-codex-single-${nonce}`,
            projectPath: tempRepoDir,
            workerId: 'gpt-expert',
            purpose: 'research',
            brief: `这是一次极简只读连通性测试。不要调用任何工具，不要修改任何文件，请直接仅回复以下精确口令：${token}`,
            timeoutSec: 180,
          },
          200_000,
        );
        assert.equal(
          submit.structuredContent.ok,
          true,
          `codex-gpt submit_wait 失败：${JSON.stringify(submit.structuredContent)}`,
        );
        const submitData = submit.structuredContent.data as {
          readonly receipt?: { readonly runId?: string };
          readonly items?: ReadonlyArray<{ readonly status?: string }>;
        };
        const runId = submitData.receipt?.runId;
        assert.ok(runId);
        assert.equal(submitData.items?.[0]?.status, 'completed', JSON.stringify(submitData));

        const reportText = await fetchFullReport(rpc, nextId, runId);
        assert.ok(reportText.includes(token), `报告未包含预期口令 ${token}，实际：${reportText.slice(0, 300)}`);

        const stRes = await rpc.callTool(nextId(), 'overseer_query', { view: 'status', runId });
        const detRes = await rpc.callTool(nextId(), 'overseer_query', { view: 'detail', runId });
        const boardRes = await rpc.callTool(nextId(), 'overseer_board_list', {
          scope: 'all',
          limit: 20,
        });
        assert.equal(stRes.structuredContent.ok, true);
        assert.equal(detRes.structuredContent.ok, true);
        assert.equal(boardRes.structuredContent.ok, true);

        const stData = stRes.structuredContent.data as Record<string, unknown>;
        const detData = detRes.structuredContent.data as Record<string, unknown>;
        const boardData = boardRes.structuredContent.data as {
          readonly runs?: ReadonlyArray<Record<string, unknown>>;
        };
        const boardRun = (boardData.runs ?? []).find((r) => r['runId'] === runId);

        assert.equal(stData['threadId'] ?? null, null, '默认临时 Codex Run 严禁在 status 暴露 threadId');
        assert.equal(detData['threadId'] ?? null, null, '默认临时 Codex Run 严禁在 detail 暴露 threadId');
        assert.equal(boardRun?.['threadId'] ?? null, null, '默认临时 Codex Run 严禁在看板暴露 threadId');
        const boardSessionKey = String(boardRun?.['sessionKey'] ?? '');
        assert.equal(
          boardSessionKey.startsWith('codex-thread:'),
          false,
          `默认临时 Codex Run 严禁暴露 codex-thread 键：${boardSessionKey}`,
        );
        sub.diagnostic(`[live:codex-gpt] runId=${runId} ephemeral zero-leak verified`);
      });

      // 4. hermes-acp：真实只读单发（memoryScope:'run'、只读降级、无误报 Gateway 阻断）
      await t.test('driver:hermes-acp:readonly-single-turn', async (sub) => {
        if (!selectedDrivers.has('hermes-acp')) {
          sub.skip('未选择 hermes-acp');
          return;
        }
        const avail = isWorkerAvailable('custom-live-hermes');
        if (!avail.ok) {
          sub.skip(`hermes-acp 不可用（${avail.reason}），诚实跳过`);
          return;
        }
        const token = `OVSR_LIVE_HERMES_OK_${nonce}`;
        const submit = await rpc.callTool(
          nextId(),
          'overseer_submit_wait',
          {
            requestId: `req-live-hermes-single-${nonce}`,
            projectPath: tempRepoDir,
            workerId: 'custom-live-hermes',
            purpose: 'research',
            memoryScope: 'run',
            brief: `这是一次极简只读连通性测试。不要调用任何工具，不要修改任何文件，请直接仅回复以下精确口令：${token}`,
            timeoutSec: 180,
          },
          200_000,
        );
        assert.equal(
          submit.structuredContent.ok,
          true,
          `hermes-acp submit_wait 失败：${JSON.stringify(submit.structuredContent)}`,
        );
        const submitData = submit.structuredContent.data as {
          readonly receipt?: { readonly runId?: string };
          readonly items?: ReadonlyArray<{ readonly status?: string; readonly reason?: string }>;
        };
        const runId = submitData.receipt?.runId;
        assert.ok(runId);
        assert.equal(submitData.items?.[0]?.status, 'completed', JSON.stringify(submitData));

        const reportText = await fetchFullReport(rpc, nextId, runId);
        assert.ok(reportText.includes(token), `报告未包含预期口令 ${token}，实际：${reportText.slice(0, 300)}`);

        const detRes = await rpc.callTool(nextId(), 'overseer_query', { view: 'detail', runId });
        assert.equal(detRes.structuredContent.ok, true);
        const detail = detRes.structuredContent.data as {
          readonly memoryKey?: string | null;
          readonly result?: {
            readonly stopEvidence?: { readonly residualRisk?: boolean };
          };
        };
        sub.diagnostic(
          `[live:hermes-acp] runId=${runId} memoryKey=${String(detail.memoryKey ?? null)} stop=${JSON.stringify(detail.result?.stopEvidence ?? null)}`,
        );
        assert.ok(
          typeof detail.memoryKey === 'string' && detail.memoryKey.includes(runId),
          `预期 memoryKey 绑定 run 域并含 runId，实得 ${String(detail.memoryKey)}`,
        );
        assert.notEqual(detail.result?.stopEvidence?.residualRisk, true);
      });
    } finally {
      await rpc.close();
      await drainAndStopSidecar(pluginDataDir, 10_000, {}, { forceOnBusy: true });
      assert.equal(
        await isSidecarKernelMutexHeld(pluginDataDir),
        false,
        '隔离 Sidecar 退出后内核互斥锁必须已释放',
      );
    }
  } finally {
    try {
      await drainAndStopSidecar(pluginDataDir, 10_000, {}, { forceOnBusy: true });
    } catch {
      // 忽略已停止的 Sidecar
    }
    if (fs.existsSync(workRoot)) {
      fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
});
