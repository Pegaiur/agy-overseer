// tests/integration/wave4a-policy-gates-and-reuse-drift.test.ts — Wave 4A 三驱动零提权策略门禁、Codex 只读收窄与 session-reuse 漂移回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ConfigDiagnosticsSnapshot, DriverStartContextPort } from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  PRE_START_BLOCKED_REASONS,
  computePersistentGeminiDir,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
} from '@ovsr/drivers';
import { buildSessionFingerprint, planMemberSessionReuse } from '@ovsr/sidecar';
import { createInProcessChild, type InProcessChildApi } from '../support/in-process-child.ts';

const makeTempDir = (prefix: string): string =>
  realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function makeCtx(
  adapter: 'agy-acp' | 'codex-gpt' | 'hermes-acp',
  overrides: Partial<DriverStartContextPort> = {},
): DriverStartContextPort {
  return {
    runId: `run-w4a-${adapter}`,
    instanceId: 'inst-w4a',
    caseId: 'case-w4a',
    segment: 1,
    memberId: 'm1',
    role: adapter === 'codex-gpt' ? 'gpt' : adapter === 'hermes-acp' ? 'hermes' : 'worker',
    adapter,
    purpose: adapter === 'codex-gpt' ? 'research' : 'implement',
    access: adapter === 'codex-gpt' ? 'read' : 'write',
    brief: `执行 ${adapter} 门禁验证`,
    ephemeralTriState: adapter === 'codex-gpt' ? 'ephemeral' : 'unspecified',
    ...(adapter === 'codex-gpt' ? { ephemeral: true } : {}),
    ...overrides,
  };
}

function makeAcpChild(params: {
  readonly sessionId: string;
  readonly configOptions: readonly Record<string, unknown>[];
  readonly methods?: string[];
  readonly setModeValues?: string[];
  readonly replyText?: string;
  readonly resumeError?: boolean;
  readonly onApi?: (api: InProcessChildApi) => void;
}) {
  const api = createInProcessChild((msg, ch) => {
    const method = String(msg['method'] ?? '');
    const id = msg['id'] as number | undefined;
    params.methods?.push(method);
    if (method === 'initialize') {
      ch.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
    } else if (method === 'session/new') {
      ch.send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: params.configOptions } });
    } else if (method === 'session/resume') {
      if (params.resumeError) {
        ch.send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session expired' } });
      } else {
        ch.send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: params.configOptions } });
      }
    } else if (method === 'session/set_config_option') {
      const p = msg['params'] as Record<string, unknown>;
      if (p['configId'] === 'mode') params.setModeValues?.push(String(p['value']));
      ch.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], value: p['value'] } });
    } else if (method === 'session/prompt') {
      ch.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.replyText ?? 'ok' } } },
      });
      ch.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    } else if (method === 'session/close') {
      ch.send({ jsonrpc: '2.0', id, result: {} });
      ch.exitClean(0);
    }
  });
  params.onApi?.(api);
  return api.proc;
}

test('agy-acp：>32 项完整列表内存命中第 35 项与展示裁剪、写模式不支持阻断、只读不切 plan/default 且带 readonly_policy_unverified、beforePromptWrite 终核', async () => {
  assert.equal(PRE_START_BLOCKED_REASONS.has('mode_unsupported'), true);
  assert.equal(PRE_START_BLOCKED_REASONS.has('sandbox_readonly'), true);

  const dir = makeTempDir('ovsr-w4a-agy-gates-');
  const modes36 = Array.from({ length: 36 }, (_, i) => `mode-opt-${i + 1}`);
  const mode35 = modes36[34]!;
  const opts36 = [
    { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
    { id: 'mode', currentValue: 'mode-opt-1', options: modes36.map((v) => ({ value: v })) },
  ];

  try {
    // 1. 写任务请求不在 36 项完整列表中的 mode -> blocked/mode_unsupported + preStartBlocked:true，展示裁剪 32 项
    const methods1: string[] = [];
    const d1 = createAgyAcpDriver({
      baseTempDir: dir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => makeAcpChild({ sessionId: 's-agy-1', configOptions: opts36, methods: methods1 }),
    });
    const out1 = await (await d1.start(makeCtx('agy-acp', { cwd: dir, model: 'gemini-helium' }))).wait();
    assert.equal(out1.status, 'blocked');
    assert.equal(out1.reason, 'mode_unsupported');
    assert.equal(out1.preStartBlocked, true);
    assert.equal(methods1.includes('session/prompt'), false);
    assert.ok(out1.message?.includes('workers.json') && out1.message.includes('mode-opt-1'));
    const diag1 = out1.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diag1.mode?.status, 'unsupported');
    assert.equal(diag1.mode?.requested, 'auto');
    assert.equal(diag1.mode?.allowedValues?.length, 32);
    assert.equal(diag1.mode?.allowedValuesTruncated, true);
    assert.equal(diag1.mode?.allowedValuesTotal, 36);

    // 2. 写任务显式请求第 35 项 mode-opt-35 -> 内存未截断列表命中放行，展示存储仍裁剪为 32 项
    const d2 = createAgyAcpDriver({
      baseTempDir: dir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => makeAcpChild({ sessionId: 's-agy-2', configOptions: opts36, replyText: 'item 35 ok' }),
    });
    const out2 = await (await d2.start(makeCtx('agy-acp', { cwd: dir, model: 'gemini-helium', mode: mode35 }))).wait();
    assert.equal(out2.status, 'completed');
    const diag2 = out2.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diag2.mode?.status, 'confirmed');
    assert.equal(diag2.mode?.observed, mode35);
    assert.equal(diag2.mode?.allowedValues?.length, 32);
    assert.equal(diag2.mode?.allowedValuesTruncated, true);
    assert.equal(diag2.mode?.allowedValuesTotal, 36);

    // 3. 只读任务：绝不切为 plan/default，带 readonly_policy_unverified 告警，请求不支持的 mode 仅告警不误阻断
    const setModeValues: string[] = [];
    const d3 = createAgyAcpDriver({
      baseTempDir: dir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-agy-ro',
          setModeValues,
          replyText: 'readonly ok',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
          ],
        }),
    });
    const out3 = await (await d3.start(makeCtx('agy-acp', { cwd: dir, access: 'read', purpose: 'review', model: 'gemini-helium' }))).wait();
    assert.equal(out3.status, 'completed');
    assert.equal(setModeValues.includes('plan'), false);
    assert.equal(setModeValues.includes('default'), false);
    const warns3 = (out3.result?.['warnings'] as string[]) ?? [];
    assert.ok(warns3.includes('readonly_policy_unverified'));
    assert.ok(warns3.includes('config_value_unsupported:mode=auto'));

    // 4. beforePromptWrite 终核：onBeforeSend 异步窗口内服务端推送 model 漂移 -> blocked/model_unavailable + preStartBlocked:true
    let childApi4: InProcessChildApi | null = null;
    const methods4: string[] = [];
    const d4 = createAgyAcpDriver({
      baseTempDir: dir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-agy-drift',
          methods: methods4,
          onApi: (a) => { childApi4 = a; },
          configOptions: [
            { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-flash' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] },
          ],
        }),
    });
    const out4 = await (
      await d4.start(
        makeCtx('agy-acp', {
          cwd: dir,
          model: 'gemini-4-neon',
          hooks: {
            onBeforeSend: async () => {
              childApi4?.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: 's-agy-drift', update: { sessionUpdate: 'config_option_update', configId: 'model', currentValue: 'gemini-flash' } },
              });
              await new Promise((r) => setTimeout(r, 20));
            },
          },
        }),
      )
    ).wait();
    assert.equal(out4.status, 'blocked');
    assert.equal(out4.reason, 'model_unavailable');
    assert.equal(out4.preStartBlocked, true);
    assert.equal(methods4.includes('session/prompt'), false);
    const diag4 = out4.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diag4.model?.status, 'mismatch');
    assert.equal(diag4.model?.observed, 'gemini-flash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt：只读单向收窄与安全降级、发送不明严守 unknown 留锁、写任务 workspaceWrite 零误杀、readOnly 启前阻断与续聊模型失配阻断', async () => {
  const dir = makeTempDir('ovsr-w4a-codex-gates-');
  const codexDriver = (
    onMsg: (msg: Record<string, unknown>, api: InProcessChildApi) => void,
    extra: { readonly rpcTimeoutMs?: number } = {},
  ) =>
    createCodexGptDriver({
      ...extra,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => createInProcessChild(onMsg).proc,
    });

  try {
    // 1. 只读新线程：先传 sandbox:'read-only'，-32602 降级重发一次并记双告警
    const startCalls1: Record<string, unknown>[] = [];
    const out1 = await (
      await codexDriver((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'] as number | undefined;
        const p = (msg['params'] ?? {}) as Record<string, unknown>;
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
        else if (m === 'thread/start') {
          startCalls1.push(p);
          if (startCalls1.length === 1) api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: unknown field sandbox' } });
          else api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-ro-1', ephemeral: true } } });
        } else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-ro-1', status: { type: 'idle' } } } });
        else if (m === 'turn/start') {
          api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-ro-1' } } });
          api.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-ro-1', turn: { id: 'turn-ro-1', status: 'completed', outputText: 'ro downgraded ok' } } });
        }
      }).start(makeCtx('codex-gpt', { cwd: dir, access: 'read' }))
    ).wait();
    assert.equal(out1.status, 'completed');
    assert.equal(startCalls1.length, 2);
    assert.equal(startCalls1[0]?.['sandbox'], 'read-only');
    assert.equal('sandbox' in (startCalls1[1] ?? {}), false);
    const w1 = (out1.result?.['warnings'] as string[]) ?? [];
    assert.ok(w1.includes('readonly_sandbox_downgraded') && w1.includes('readonly_policy_unverified'));

    // 2. 只读续聊单轮 turn/start 传 sandboxPolicy:{type:'readOnly'}，确证 -32602 且未见 turn/started 时降级重发一次
    const turnCalls2: Record<string, unknown>[] = [];
    const out2 = await (
      await codexDriver((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'] as number | undefined;
        const p = (msg['params'] ?? {}) as Record<string, unknown>;
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
        else if (m === 'thread/resume') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-res-1', sandbox: { type: 'workspaceWrite' } } } });
        else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-res-1', status: { type: 'idle' }, turns: [] } } });
        else if (m === 'turn/start') {
          turnCalls2.push(p);
          if (turnCalls2.length === 1) api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: unsupported sandboxPolicy' } });
          else {
            api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-res-2' } } });
            api.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-res-1', turn: { id: 'turn-res-2', status: 'completed', outputText: 'resume ro ok' } } });
          }
        }
      }).start(makeCtx('codex-gpt', { cwd: dir, access: 'read', ephemeral: false, ephemeralTriState: 'persistent', threadId: 'thr-res-1' }))
    ).wait();
    assert.equal(out2.status, 'completed');
    assert.equal(turnCalls2.length, 2);
    assert.deepEqual(turnCalls2[0]?.['sandboxPolicy'], { type: 'readOnly' });
    assert.equal('sandboxPolicy' in (turnCalls2[1] ?? {}), false);
    const w2 = (out2.result?.['warnings'] as string[]) ?? [];
    assert.ok(w2.includes('readonly_sandbox_downgraded') && w2.includes('readonly_policy_unverified'));

    // 3. 只读续聊 turn/start 发送不明（超时 / 断线 / 已见 turn/started）严禁重发，诚实保持 unknown 留锁
    for (const mode of ['timeout', 'disconnect', 'saw_turn_started'] as const) {
      let turnCallCount = 0;
      const outU = await (
        await codexDriver(
          (msg, api) => {
            const m = String(msg['method'] ?? '');
            const id = msg['id'] as number | undefined;
            if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
            else if (m === 'thread/resume') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-unc-1' } } });
            else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-unc-1', status: { type: 'idle' }, turns: [] } } });
            else if (m === 'turn/start') {
              turnCallCount += 1;
              if (mode === 'disconnect') api.exitClean(1);
              else if (mode === 'saw_turn_started') {
                api.send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-unc-1', turnId: 'turn-early' } });
                api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: sandboxPolicy' } });
              }
            }
          },
          { rpcTimeoutMs: 80 },
        ).start(makeCtx('codex-gpt', { cwd: dir, access: 'read', ephemeral: false, ephemeralTriState: 'persistent', threadId: 'thr-unc-1' }))
      ).wait();
      assert.equal(turnCallCount, 1, `mode=${mode} 发送结果不明严禁重发 turn/start`);
      assert.equal(outU.status, 'unknown', `mode=${mode} 必须保持 unknown 留锁`);
      assert.equal(outU.reason, 'turn_start_failed');
    }

    // 4. 写任务 workspaceWrite + on-request + user 零误杀，configDiagnostics 单源存 binding_json 不双写 result
    const outWriteOk = await (
      await codexDriver((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'] as number | undefined;
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
        else if (m === 'thread/start') {
          api.send({
            jsonrpc: '2.0',
            id,
            result: {
              thread: {
                id: 'thr-wr-ok', ephemeral: true, model: 'gpt-5.4',
                sandbox: { type: 'workspaceWrite', writableRoots: ['W:/local/secret'], networkAccess: false },
                approvalPolicy: 'on-request', approvalsReviewer: 'user',
              },
            },
          });
        } else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-wr-ok', status: { type: 'idle' } } } });
        else if (m === 'turn/start') {
          api.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-wr-ok' } } });
          api.send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-wr-ok', turn: { id: 'turn-wr-ok', status: 'completed', outputText: 'write ok' } } });
        }
      }).start(makeCtx('codex-gpt', { cwd: dir, access: 'write', purpose: 'implement', model: 'gpt-5.4' }))
    ).wait();
    assert.equal(outWriteOk.status, 'completed');
    const diagOk = outWriteOk.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagOk.sandbox?.status, 'confirmed');
    assert.equal(diagOk.model?.status, 'confirmed');
    assert.equal('configDiagnostics' in (outWriteOk.result ?? {}), false);

    // 5. 写任务确证 readOnly 沙箱 -> blocked/sandbox_readonly + preStartBlocked:true，不发 turn/start
    const methodsRoWrite: string[] = [];
    const outWriteRo = await (
      await codexDriver((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'] as number | undefined;
        methodsRoWrite.push(m);
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
        else if (m === 'thread/start') {
          api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-wr-ro', ephemeral: true, sandbox: { type: 'readOnly', networkAccess: false } } } });
        }
      }).start(makeCtx('codex-gpt', { cwd: dir, access: 'write', purpose: 'implement' }))
    ).wait();
    assert.equal(outWriteRo.status, 'blocked');
    assert.equal(outWriteRo.reason, 'sandbox_readonly');
    assert.equal(outWriteRo.preStartBlocked, true);
    assert.equal(methodsRoWrite.includes('turn/start'), false);
    const diagRo = outWriteRo.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.deepEqual(diagRo.sandbox, { requested: 'workspace-write', observed: 'readOnly', status: 'mismatch' });

    // 6. 续聊 thread/settings/update 显式改模型失败且已知原模型不符 -> blocked/model_unavailable + preStartBlocked:true
    const methodsModelFail: string[] = [];
    const outModelFail = await (
      await codexDriver((msg, api) => {
        const m = String(msg['method'] ?? '');
        const id = msg['id'] as number | undefined;
        methodsModelFail.push(m);
        if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
        else if (m === 'thread/resume') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-mdl-1', model: 'gpt-4o' } } });
        else if (m === 'thread/settings/update') api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'model unsupported' } });
        else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-mdl-1', model: 'gpt-4o', status: { type: 'idle' }, turns: [] } } });
      }).start(makeCtx('codex-gpt', { cwd: dir, access: 'read', ephemeral: false, ephemeralTriState: 'persistent', threadId: 'thr-mdl-1', model: 'gpt-5.4' }))
    ).wait();
    assert.equal(outModelFail.status, 'blocked');
    assert.equal(outModelFail.reason, 'model_unavailable');
    assert.equal(outModelFail.preStartBlocked, true);
    assert.equal(methodsModelFail.includes('turn/start'), false);
    const diagMdl = outModelFail.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagMdl.model?.status, 'unsupported');
    assert.equal(diagMdl.model?.observed, 'gpt-4o');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hermes-acp：写任务显式 mode 失配阻断 mode_unsupported，且只读 edit_approval_policy=ask 强守卫不退化', async () => {
  const dir = makeTempDir('ovsr-w4a-hermes-gates-');
  try {
    const methods1: string[] = [];
    const d1 = createHermesAcpDriver({
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-hermes-1',
          methods: methods1,
          configOptions: [{ id: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] }],
        }),
    });
    const out1 = await (await d1.start(makeCtx('hermes-acp', { cwd: dir, access: 'write', mode: 'session' }))).wait();
    assert.equal(out1.status, 'blocked');
    assert.equal(out1.reason, 'mode_unsupported');
    assert.equal(out1.preStartBlocked, true);
    assert.equal(methods1.includes('session/prompt'), false);

    const d2 = createHermesAcpDriver({
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-hermes-ro',
          configOptions: [{ id: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'workspace_session' }] }],
        }),
    });
    const out2 = await (await d2.start(makeCtx('hermes-acp', { cwd: dir, access: 'read', purpose: 'review' }))).wait();
    assert.equal(out2.status, 'blocked');
    assert.equal(out2.reason, 'readonly_policy_downgrade_failed');
    assert.equal(out2.preStartBlocked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-reuse：历史 observed 模型/模式/沙箱漂移拦截自动复用并标 observed_policy_drift，手动显式 resumeSessionId/threadId 永不降级', async () => {
  const dir = makeTempDir('ovsr-w4a-reuse-drift-');
  const dbPath = path.join(dir, 'state.sqlite');
  const worktreesDir = path.join(dir, 'worktrees');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(dbPath);

  const seedCaseAndCompleteRun = (params: {
    readonly reqId: string;
    readonly template: 'consult' | 'review_loop' | 'single';
    readonly adapter: 'agy-acp' | 'codex-gpt';
    readonly access: 'read' | 'write';
    readonly model: string;
    readonly mode?: string;
    readonly binding: Record<string, unknown>;
  }) => {
    const startRes = store.startCase({
      requestId: params.reqId,
      instanceId: 'inst-drift',
      projectId: 'proj-drift',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: { cwd: repoDir, checkoutRoot: repoDir, checkoutKey: `nongit:${repoDir}`, repoKey: `nongit:${repoDir}`, cwdRel: '.', gitState: 'non_git' },
      title: 'drift test',
      brief: 'test',
      adapter: params.adapter,
      purpose: params.access === 'write' ? 'implement' : 'consult',
      access: params.access,
      canonicalIntent: JSON.stringify({ req: params.reqId }),
      ephemeral: false,
      inputPayload: { brief: 'test', ephemeral: false, model: params.model, ...(params.mode ? { mode: params.mode } : {}), cwd: repoDir },
      executionSnapshot: { snapshotVersion: 1, adapter: params.adapter, model: params.model, mode: params.mode ?? (params.adapter === 'agy-acp' ? 'auto' : null) },
    });
    const agyDir = computePersistentGeminiDir(worktreesDir, startRes.caseId, 1);
    fs.mkdirSync(agyDir, { recursive: true });
    const fullBinding = {
      ...params.binding,
      ...(params.adapter === 'agy-acp' ? { geminiDir: agyDir } : {}),
      fingerprint: buildSessionFingerprint({
        adapter: params.adapter,
        model: params.model,
        thoughtLevel: null,
        mode: params.mode ?? 'auto',
        access: params.access,
        cwd: repoDir,
      }),
    };
    store.markStarted({ runId: startRes.runId, instanceId: 'inst-drift', binding: fullBinding });
    store.commitRunSettlementAndAdvance({
      runId: startRes.runId,
      instanceId: 'inst-drift',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: fullBinding,
      result: { summary: 'done' },
      stopEvidence: { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null },
    });
    return { caseId: startRes.caseId, runId: startRes.runId };
  };

  try {
    // 1. AGY 历史 observed.mode 漂移 -> 拦自动复用落 seed + observed_policy_drift
    const cAgyMode = seedCaseAndCompleteRun({
      reqId: 'req-agy-mode-drift',
      template: 'consult',
      adapter: 'agy-acp',
      access: 'read',
      model: 'gemini-helium',
      mode: 'auto',
      binding: { acpSessionId: 'sess-agy-1', config: { observed: { model: 'gemini-helium', mode: 'default' } } },
    });
    const planAgyMode = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: { ...store.queryCaseDetailAllPosts(cAgyMode.caseId, { viewer: 'internal_gather' })!, template: 'consult' },
      runId: 'run-next-1',
      memberId: 'm1',
      adapter: 'agy-acp',
      access: 'read',
      purpose: 'consult',
      model: 'gemini-helium',
      mode: 'auto',
      cwd: repoDir,
      worktreesDir,
      runInput: { turnContext: { stage: 'consult' } },
    });
    assert.equal(planAgyMode.mode, 'seed');
    assert.equal(planAgyMode.sessionResetReason, 'observed_policy_drift');

    // 2. Codex 历史 observed.model 漂移 -> 拦自动复用落 seed + observed_policy_drift
    const cCodexModel = seedCaseAndCompleteRun({
      reqId: 'req-codex-model-drift',
      template: 'consult',
      adapter: 'codex-gpt',
      access: 'read',
      model: 'gpt-5.4',
      binding: {
        threadId: 'thr-drift-1',
        turnId: 'turn-1',
        observed: { model: 'gpt-4o' },
        configDiagnostics: { model: { requested: 'gpt-5.4', observed: 'gpt-4o', status: 'mismatch' } },
      },
    });
    const planCodexModel = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: { ...store.queryCaseDetailAllPosts(cCodexModel.caseId, { viewer: 'internal_gather' })!, template: 'consult' },
      runId: 'run-next-2',
      memberId: 'm1',
      adapter: 'codex-gpt',
      access: 'read',
      purpose: 'consult',
      model: 'gpt-5.4',
      cwd: repoDir,
      runInput: { ephemeral: false, turnContext: { stage: 'consult' } },
    });
    assert.equal(planCodexModel.mode, 'seed');
    assert.equal(planCodexModel.sessionResetReason, 'observed_policy_drift');

    // 3. Codex 写任务历史 observed.sandbox 确证 readOnly -> 拦自动复用落 seed + observed_policy_drift
    const cCodexRo = seedCaseAndCompleteRun({
      reqId: 'req-codex-ro-drift',
      template: 'review_loop',
      adapter: 'codex-gpt',
      access: 'write',
      model: 'gpt-5.4',
      binding: {
        threadId: 'thr-drift-2',
        turnId: 'turn-2',
        observed: { model: 'gpt-5.4', sandbox: 'readOnly', sandboxDetail: { mode: 'read-only', rawType: 'readOnly' } },
      },
    });
    const planCodexRo = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: { ...store.queryCaseDetailAllPosts(cCodexRo.caseId, { viewer: 'internal_gather' })!, template: 'review_loop' },
      runId: 'run-next-3',
      memberId: 'm1',
      adapter: 'codex-gpt',
      access: 'write',
      purpose: 'rework',
      model: 'gpt-5.4',
      cwd: repoDir,
      runInput: { ephemeral: false, turnContext: { stage: 'rework' } },
    });
    assert.equal(planCodexRo.mode, 'seed');
    assert.equal(planCodexRo.sessionResetReason, 'observed_policy_drift');

    // 4. 手动显式 threadId（single）与手动显式 resumeSessionId（agy-acp 驱动）绝不降级 session/new
    const cManual = seedCaseAndCompleteRun({
      reqId: 'req-codex-manual',
      template: 'single',
      adapter: 'codex-gpt',
      access: 'write',
      model: 'gpt-5.4',
      binding: { threadId: 'thr-manual-1', turnId: 'turn-m1', observed: { sandbox: 'readOnly' } },
    });
    const planManual = planMemberSessionReuse({
      phase: 'launch',
      store,
      caseDetail: store.queryCaseDetailAllPosts(cManual.caseId, { viewer: 'internal_gather' })!,
      runId: 'run-manual-next',
      memberId: 'm1',
      adapter: 'codex-gpt',
      access: 'write',
      purpose: 'implement',
      model: 'gpt-5.4',
      cwd: repoDir,
      explicitThreadId: 'thr-manual-1',
      runInput: { ephemeral: false, threadId: 'thr-manual-1' },
    });
    assert.equal(planManual.mode, 'persistent_manual');
    assert.equal(planManual.threadId, 'thr-manual-1');

    const agyResumeMethods: string[] = [];
    const dManualAgy = createAgyAcpDriver({
      baseTempDir: dir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => makeAcpChild({ sessionId: 's-man', configOptions: [], methods: agyResumeMethods, resumeError: true }),
    });
    const outManualAgy = await (await dManualAgy.start(makeCtx('agy-acp', { cwd: dir, resumeSessionId: 'sess-explicit-999' }))).wait();
    assert.equal(outManualAgy.status, 'blocked');
    assert.equal(outManualAgy.reason, 'resume_failed');
    assert.equal(outManualAgy.preStartBlocked, true);
    assert.equal(agyResumeMethods.includes('session/new'), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
