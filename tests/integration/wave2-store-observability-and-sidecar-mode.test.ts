// tests/integration/wave2-store-observability-and-sidecar-mode.test.ts — Wave 2 Store 观测投影隔离、binding-sync 零路径泄漏与 Sidecar mode 消歧集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  type DriverStartContextPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  HERMES_ACP_ARGS,
  createDefaultDriverRegistry,
  createFakeDriver,
  createHermesAcpDriver,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_HERMES_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-hermes-acp.ts');

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProbe(cwd: string): WorkspaceProbeResult {
  const norm = cwd.replaceAll('\\', '/');
  return {
    cwd,
    checkoutRoot: cwd,
    checkoutKey: `nongit:${norm}`,
    repoKey: `nongit:${norm}`,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

test('Store status / case_status 增量观测投影、binding-sync 零路径泄漏且严禁膨胀 list / case_list', async () => {
  const dir = withTempDir('ovsr-w2-store-obs-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeProbe(dir);
    const started = store.startCase({
      requestId: 'req-w2-obs-1',
      instanceId: 'inst-w2',
      projectId: 'proj-w2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: 'Wave 2 观测投影验证',
      brief: '验证 status 与 case_status 投影边界',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: '{"action":"start","brief":"w2"}',
    });

    // 1. 写入含本机绝对路径 writableRoots 的对象态 sandbox、configDiagnostics 与 gatewayState -> binding-sync 必须彻底脱敏
    store.updateRunBinding({
      runId: started.runId,
      instanceId: 'inst-w2',
      binding: {
        threadId: 'thr-w2-1',
        ephemeral: false,
        observed: {
          model: 'gpt-5.3-codex',
          sandbox: {
            type: 'workspaceWrite',
            writableRoots: ['C:\\Users\\alice\\top-secret-repo'],
            networkAccess: true,
          },
        },
        configDiagnostics: {
          model: {
            requested: 'gpt-5.3-codex',
            observed: 'gpt-5.3-codex',
            status: 'confirmed',
          },
        },
        gatewayState: 'capabilityDeclared',
      },
    });

    store.markStarted({
      runId: started.runId,
      instanceId: 'inst-w2',
      activityText: 'editing_code',
    });

    // 检查 detail 中 binding 与 execution 均无本机路径泄漏
    const detail = store.queryRunDetailView(started.runId);
    assert.ok(detail);
    const detailJson = JSON.stringify(detail);
    assert.equal(detailJson.includes('top-secret-repo'), false, 'binding/execution 严禁泄漏 writableRoots');
    assert.equal((detail.binding['observed'] as Record<string, unknown>)['sandbox'], 'workspaceWrite');
    assert.deepEqual((detail.binding['observed'] as Record<string, unknown>)['sandboxDetail'], {
      mode: 'workspace-write',
      rawType: 'workspaceWrite',
      networkAccess: true,
      writableRootsCount: 1,
    });

    // 2. status 视图透出 configDiagnostics / sandbox / gatewayState
    const statusView = store.queryRunStatusView(started.runId);
    assert.ok(statusView);
    assert.equal(statusView.sandbox, 'workspaceWrite');
    assert.equal(statusView.gatewayState, 'capabilityDeclared');
    assert.equal(statusView.configDiagnostics?.model?.status, 'confirmed');

    // 3. list(compact) 与 list(full) 严禁膨胀观测字段
    const listCompact = store.queryListRunsView({ detail: 'compact' });
    assert.equal(listCompact.runs.length, 1);
    const compactRun = listCompact.runs[0] as unknown as Record<string, unknown>;
    assert.equal(compactRun['configDiagnostics'], undefined);
    assert.equal(compactRun['sandbox'], undefined);
    assert.equal(compactRun['gatewayState'], undefined);
    assert.equal(compactRun['liveness'], undefined);
    assert.equal(compactRun['warnings'], undefined);

    const listFull = store.queryListRunsView({ detail: 'full' });
    assert.equal(listFull.runs.length, 1);
    const fullRun = listFull.runs[0] as unknown as Record<string, unknown>;
    assert.equal(fullRun['configDiagnostics'], undefined);
    assert.equal(fullRun['sandbox'], undefined);
    assert.equal(fullRun['gatewayState'], undefined);

    // 4. case_status 直接查 runs 表附带当前段在途 activeRuns（独立于 selectedReports），且不污染 case_list
    const caseStatus = store.queryCaseStatusView(started.caseId);
    assert.ok(caseStatus);
    assert.equal(caseStatus.selectedReports, undefined);
    assert.equal(caseStatus.activeRuns?.length, 1);
    assert.equal(caseStatus.activeRuns?.[0]?.runId, started.runId);
    assert.equal(caseStatus.activeRuns?.[0]?.memberId, 'm1');
    assert.equal(caseStatus.activeRuns?.[0]?.status, 'running');
    assert.equal(caseStatus.activeRuns?.[0]?.activityText, 'editing_code');
    assert.equal(typeof caseStatus.activeRuns?.[0]?.updatedAt, 'string');

    const caseListCompact = store.queryCaseListView({ detail: 'compact' });
    const caseListFull = store.queryCaseListView({ detail: 'full' });
    assert.equal((caseListCompact.cases[0] as unknown as Record<string, unknown>)['activeRuns'], undefined);
    assert.equal((caseListFull.cases[0] as unknown as Record<string, unknown>)['activeRuns'], undefined);

    // 5. 结算带 liveness（含禁止字段检验过滤）与超过 8 条 warnings -> status 视图严格裁剪至 8 条且过滤非法 liveness 字段
    store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'inst-w2',
      status: 'completed',
      reason: 'end_turn',
      result: {
        liveness: {
          phase: 'completed',
          lastFrameAt: '2026-12-28T00:10:00.000Z',
          remoteState: 'idle',
          text: 'forbidden-body',
        },
        warnings: Array.from({ length: 12 }, (_, i) => `w-${i + 1}`),
      },
    });

    const settledStatus = store.queryRunStatusView(started.runId);
    assert.ok(settledStatus);
    assert.equal(settledStatus.warnings?.length, 8);
    assert.deepEqual(settledStatus.liveness, {
      phase: 'completed',
      lastFrameAt: '2026-12-28T00:10:00.000Z',
      remoteState: 'idle',
    });

    // 无在途 Run 时 case_status 省略 activeRuns
    const settledCaseStatus = store.queryCaseStatusView(started.caseId);
    assert.equal(settledCaseStatus?.activeRuns, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SidecarService 直连入口按 members 消歧顶层 mode，且 hermes-acp 仅单源写入 binding.configDiagnostics', async () => {
  const dir = withTempDir('ovsr-w2-sidecar-mode-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const fake = createFakeDriver({ id: 'agy-acp' });
  const registry = createDefaultDriverRegistry();
  registry.registerAdapter(fake);
  const engine = new CaseEngine({
    instanceId: 'inst-w2-svc',
    store,
    drivers: registry,
    signals: {
      async writeDone() {
        return '';
      },
      readDone() {
        return null;
      },
      prune() {
        return 0;
      },
    },
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    probeWorkspaceFn: async (cwd) => makeProbe(cwd),
  });

  try {
    // 1. dispatch / 无 members 单发 case(start) 拒收等待模式保留字 any/all
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { brief: 'test', mode: 'any', projectPath: dir, adapter: 'agy-acp' },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'reserved_wait_mode',
    );

    // 2. 含 members（含 template='single' 带 members）拒收顶层 mode
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-svc-members-top-mode',
            template: 'single',
            brief: 'test',
            mode: 'auto',
            projectPath: dir,
            members: [{ id: 'm1', adapter: 'agy-acp', workerId: 'agy-acp' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'top_level_mode_forbidden_with_members',
    );

    // 3. 含 members 传非法非空字符串 members[0].mode 被拒
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-svc-bad-member-mode',
            template: 'single',
            brief: 'test',
            projectPath: dir,
            members: [{ id: 'm1', adapter: 'agy-acp', workerId: 'agy-acp', mode: '   ' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'invalid_member_mode',
    );

    // 4. hermes-acp 真实离线子进程：configDiagnostics 仅写入 bindingPatch，绝不与 result 双写，且运行期平铺更新刷新 diagnostics
    const scenarioPath = path.join(dir, 'hermes-diag.json');
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        emitRuntimeConfigUpdate: {
          sessionUpdate: 'config_option_update',
          configId: 'model',
          value: 'openai:gpt-5',
        },
      }),
      'utf8',
    );
    const hermes = createHermesAcpDriver({
      buildSpawnSpec: ({ defaultArgs, env }) => {
        assert.deepEqual(defaultArgs, HERMES_ACP_ARGS);
        return {
          command: process.execPath,
          args: [FAKE_HERMES_SCRIPT, ...defaultArgs],
          env: { ...env, OVSR_FAKE_HERMES_SCENARIO_FILE: scenarioPath },
        };
      },
    });
    const ctx: DriverStartContextPort = {
      runId: 'run-hermes-diag',
      instanceId: 'inst-w2-svc',
      caseId: 'case-hermes-diag',
      segment: 1,
      memberId: 'm1',
      role: 'hermes',
      adapter: 'hermes-acp',
      purpose: 'implement',
      access: 'write',
      brief: '验证 Hermes 单源 configDiagnostics',
      ephemeralTriState: 'unspecified',
      cwd: dir,
      model: 'claude-sonnet-4',
    };
    const out = await (await hermes.start(ctx)).wait();
    assert.equal(out.status, 'completed');
    assert.equal(out.result?.['configDiagnostics'], undefined, 'configDiagnostics 严禁双写至 result_json');
    const diag = out.bindingPatch?.['configDiagnostics'] as Record<string, Record<string, unknown>>;
    assert.ok(diag);
    // 请求 claude-sonnet-4（解析为 anthropic:claude-sonnet-4），运行期平铺更新为 openai:gpt-5 -> 终态观测到 mismatch
    assert.equal(diag['model']?.['requested'], 'claude-sonnet-4');
    assert.equal(diag['model']?.['observed'], 'openai:gpt-5');
    assert.equal(diag['model']?.['status'], 'mismatch');
    assert.deepEqual(diag['model']?.['allowedValues'], ['anthropic:claude-sonnet-4', 'openai:gpt-5']);
    assert.equal(out.bindingPatch?.['gatewayState'], null);

    // 5. B5 回归：Sidecar 直连 resume 严禁静默吞掉 mode 或 actorSubject 等非法字段
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-resume-bad-mode',
            caseId: 'case-any',
            expectedRevision: 1,
            mode: 'auto',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'resume_mode_forbidden',
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-resume-bad-actor',
            caseId: 'case-any',
            expectedRevision: 1,
            actorSubject: 'host',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'invalid_resume_field',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
