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
  computeWorkerGeminiDir,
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
  readonly setModeError?: { readonly code: number; readonly message: string };
  readonly setModeEcho?: string;
  readonly onSetModeRaw?: (ch: InProcessChildApi, id: number | undefined, params: Record<string, unknown>) => boolean;
  readonly onPromptBeforeReply?: (ch: InProcessChildApi) => void;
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
      if (p['configId'] === 'mode') {
        params.setModeValues?.push(String(p['value']));
        if (params.onSetModeRaw?.(ch, id, p)) {
          return;
        }
        if (params.setModeError) {
          ch.send({ jsonrpc: '2.0', id, error: params.setModeError });
          return;
        }
        ch.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], value: params.setModeEcho ?? p['value'] } });
        return;
      }
      ch.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], value: p['value'] } });
    } else if (method === 'session/prompt') {
      params.onPromptBeforeReply?.(ch);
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

test('Wave 2：AGY 只读跳过 accept-edits、三事实解耦、reserve/launch 双阶段复用、正常写轮复用与 prior_blocked 优先级', async () => {
  const dir = makeTempDir('ovsr-w2-mode-facts-');
  const dbPath = path.join(dir, 'state.sqlite');
  const worktreesDir = path.join(dir, 'worktrees');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(dbPath);

  const persistAgyOutcome = (params: {
    readonly reqId: string;
    readonly access: 'read' | 'write';
    readonly purpose: string;
    readonly mode?: string;
    readonly status: 'completed' | 'blocked';
    readonly reason: string;
    readonly bindingPatch: Record<string, unknown>;
    readonly isV6Worker?: boolean;
    readonly targetDir?: string;
  }) => {
    const cwd = params.targetDir ?? repoDir;
    fs.mkdirSync(cwd, { recursive: true });
    const startRes = params.isV6Worker
      ? store.createWorkerDispatch({
          requestId: params.reqId,
          instanceId: 'inst-w2',
          projectId: 'proj-w2',
          projectRoot: cwd,
          frozenCwd: cwd,
          workspace: { cwd, checkoutRoot: cwd, checkoutKey: `nongit:${cwd}`, repoKey: `nongit:${cwd}`, cwdRel: '.', gitState: 'non_git' },
          title: 'w2 mode worker test',
          brief: 'test',
          profile: 'agy-expert',
          adapter: 'agy-acp',
          purpose: params.purpose,
          access: params.access,
          keep: true,
          model: 'gemini-helium',
          ...(params.mode ? { mode: params.mode } : {}),
          inputPayload: { brief: 'test', ephemeral: false, model: 'gemini-helium', ...(params.mode ? { mode: params.mode } : {}), cwd },
          executionSnapshot: {
            snapshotVersion: 1,
            adapter: 'agy-acp',
            model: 'gemini-helium',
            mode: params.mode ?? 'auto',
            keep: true,
          },
        })
      : store.startCase({
          requestId: params.reqId,
          instanceId: 'inst-w2',
          projectId: 'proj-w2',
          projectRoot: cwd,
          frozenCwd: cwd,
          workspace: { cwd, checkoutRoot: cwd, checkoutKey: `nongit:${cwd}`, repoKey: `nongit:${cwd}`, cwdRel: '.', gitState: 'non_git' },
          title: 'w2 mode test',
          brief: 'test',
          adapter: 'agy-acp',
          purpose: params.purpose,
          access: params.access,
          canonicalIntent: JSON.stringify({ req: params.reqId }),
          ephemeral: false,
          inputPayload: { brief: 'test', ephemeral: false, model: 'gemini-helium', ...(params.mode ? { mode: params.mode } : {}), cwd },
          executionSnapshot: {
            snapshotVersion: 1,
            adapter: 'agy-acp',
            model: 'gemini-helium',
            mode: params.mode ?? 'auto',
          },
        });
    const agyDir = params.isV6Worker
      ? computeWorkerGeminiDir(worktreesDir, startRes.caseId)
      : computePersistentGeminiDir(worktreesDir, startRes.caseId, 1);
    fs.mkdirSync(agyDir, { recursive: true });
    const fullBinding = {
      ...params.bindingPatch,
      acpSessionId: 'sess-w2',
      geminiDir: agyDir,
      fingerprint: buildSessionFingerprint({
        adapter: 'agy-acp',
        model: 'gemini-helium',
        thoughtLevel: null,
        mode: params.mode ?? 'auto',
        access: params.access,
        cwd,
      }),
    };
    if (params.status === 'completed') {
      store.markStarted({ runId: startRes.runId, instanceId: 'inst-w2', binding: fullBinding });
    }
    store.commitRunSettlementAndAdvance({
      runId: startRes.runId,
      instanceId: 'inst-w2',
      status: params.status,
      reason: params.reason,
      bindingPatch: fullBinding,
      result: { summary: params.status },
      stopEvidence: { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null },
    });
    const rawDetail = store.queryCaseDetailAllPosts(startRes.caseId, { viewer: 'internal_gather' })!;
    return {
      caseId: startRes.caseId,
      caseDetail: params.isV6Worker
        ? rawDetail
        : { ...rawDetail, template: 'consult' as const },
    };
  };

  const planBoth = (params: {
    readonly caseDetail: ReturnType<typeof persistAgyOutcome>['caseDetail'];
    readonly access: 'read' | 'write';
    readonly purpose: string;
    readonly mode?: string;
    readonly isV6Worker?: boolean;
    readonly targetDir?: string;
  }) => {
    const base = {
      store,
      caseDetail: params.caseDetail,
      runId: `run-next-${Math.random()}`,
      memberId: 'm1',
      adapter: 'agy-acp',
      access: params.access,
      purpose: params.purpose,
      model: 'gemini-helium',
      mode: params.mode,
      worktreesDir,
      runInput: { turnContext: { stage: params.isV6Worker ? 'single' : 'consult' } },
      ...(params.isV6Worker ? { workerInstanceId: params.caseDetail.caseId } : {}),
    };
    // reserve 不传 cwd 且绝不依赖文件系统 cwd；launch 传最终 cwd 补做完整指纹校验
    return {
      reserve: planMemberSessionReuse({ ...base, phase: 'reserve' }),
      launch: planMemberSessionReuse({ ...base, phase: 'launch', cwd: params.targetDir ?? repoDir }),
    };
  };

  try {
    // 1. 只读请求 accept-edits（另核混合大小写 Accept-Edits），宿主完整列表支持 accept-edits 且当前为 default -> 跳过设值、reserve/launch 双 resume
    const setModes1: string[] = [];
    const drvSkip = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-accept',
          setModeValues: setModes1,
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }] },
          ],
        }),
    });
    const outSkip = await (
      await drvSkip.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium', mode: 'accept-edits' }))
    ).wait();
    assert.equal(outSkip.status, 'completed');
    assert.deepEqual(setModes1, [], '只读任务严禁向宿主下发 accept-edits');
    assert.equal('configDiagnostics' in (outSkip.result ?? {}), false, 'configDiagnostics 严禁双写至 result');
    const warnsSkip = (outSkip.result?.['warnings'] as string[]) ?? [];
    assert.ok(warnsSkip.includes('readonly_policy_unverified'));
    assert.ok(warnsSkip.includes('readonly_mode_override_skipped:accept-edits'));
    const diagSkip = outSkip.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.deepEqual(diagSkip.mode, {
      requested: 'accept-edits',
      observed: 'default',
      status: 'mismatch',
      allowedValues: ['default', 'plan', 'accept-edits'],
      decision: 'readonly_skipped',
      runtimeDrifted: false,
    });
    const outSkipMixed = await (
      await drvSkip.start(makeCtx('agy-acp', { runId: 'run-w2-skip-mixed', cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium', mode: 'Accept-Edits' }))
    ).wait();
    assert.equal(outSkipMixed.status, 'completed');
    assert.deepEqual(setModes1, [], '只读任务混合大小写 Accept-Edits 亦严禁下发');
    assert.ok(((outSkipMixed.result?.['warnings'] as string[]) ?? []).includes('readonly_mode_override_skipped:accept-edits'));
    assert.equal((outSkipMixed.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot).mode?.decision, 'readonly_skipped');
    const savedSkip = persistAgyOutcome({
      reqId: 'req-w2-ro-skip',
      access: 'read',
      purpose: 'consult',
      mode: 'accept-edits',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outSkip.bindingPatch ?? {},
    });
    const bothSkip = planBoth({ caseDetail: savedSkip.caseDetail, access: 'read', purpose: 'consult', mode: 'accept-edits' });
    assert.equal(bothSkip.reserve.mode, 'resume');
    assert.equal(bothSkip.launch.mode, 'resume');
    // 写轮绝不享受只读跳过豁免
    const bothSkipWrite = planBoth({ caseDetail: savedSkip.caseDetail, access: 'write', purpose: 'implement', mode: 'accept-edits' });
    assert.equal(bothSkipWrite.reserve.mode, 'seed');
    assert.equal(bothSkipWrite.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(bothSkipWrite.launch.mode, 'seed');

    // 2. 完整 >32 项列表确证不支持默认 auto -> readonly_option_unsupported，reserve/launch 双 resume；若无有效决策依据则拒绝豁免
    const modes36NoAuto = Array.from({ length: 36 }, (_, i) => ({ value: `opt-${i + 1}` }));
    const setModes2: string[] = [];
    const drvUnsup = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-unsup',
          setModeValues: setModes2,
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'opt-1', options: modes36NoAuto },
          ],
        }),
    });
    const outUnsup = await (
      await drvUnsup.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outUnsup.status, 'completed');
    assert.deepEqual(setModes2, []);
    const diagUnsup = outUnsup.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagUnsup.mode?.decision, 'readonly_option_unsupported');
    assert.equal(diagUnsup.mode?.runtimeDrifted, false);
    assert.equal(diagUnsup.mode?.status, 'unsupported');
    assert.equal(diagUnsup.mode?.allowedValuesTruncated, true);
    const savedUnsup = persistAgyOutcome({
      reqId: 'req-w2-ro-unsup',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outUnsup.bindingPatch ?? {},
    });
    const bothUnsup = planBoth({ caseDetail: savedUnsup.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothUnsup.reserve.mode, 'resume');
    assert.equal(bothUnsup.launch.mode, 'resume');

    // 2b. 运行期清空 options: []（allowedValues 省略）不撤销协商期已确证的 readonly_option_unsupported 豁免
    const drvClearOpts = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-clear-opts',
          setModeValues: setModes2,
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
          ],
          onPromptBeforeReply: (ch) => {
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-ro-clear-opts',
                update: { sessionUpdate: 'config_option_update', configId: 'mode', options: [] },
              },
            });
          },
        }),
    });
    const outClearOpts = await (
      await drvClearOpts.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outClearOpts.status, 'completed');
    assert.deepEqual(setModes2, []);
    const diagClearOpts = outClearOpts.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagClearOpts.mode?.decision, 'readonly_option_unsupported');
    assert.equal(diagClearOpts.mode?.runtimeDrifted, false);
    assert.equal(diagClearOpts.mode?.allowedValues, undefined);
    const savedClearOpts = persistAgyOutcome({
      reqId: 'req-w2-ro-clear-opts',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outClearOpts.bindingPatch ?? {},
    });
    const bothClearOpts = planBoth({ caseDetail: savedClearOpts.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothClearOpts.reserve.mode, 'resume');
    assert.equal(bothClearOpts.launch.mode, 'resume');

    // 2c. 协商期可选列表为空时必须实际发送设值 RPC，绝不得授予 readonly_option_unsupported 豁免
    const setModesEmptyInit: string[] = [];
    const drvEmptyInit = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-empty-init',
          setModeValues: setModesEmptyInit,
          setModeEcho: 'default',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [] },
          ],
        }),
    });
    const outEmptyInit = await (
      await drvEmptyInit.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outEmptyInit.status, 'completed');
    assert.deepEqual(setModesEmptyInit, ['auto'], '协商期列表为空时严禁跳过设值 RPC');
    assert.equal((outEmptyInit.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot).mode?.decision, 'observed_mismatch');
    const savedEmptyInit = persistAgyOutcome({
      reqId: 'req-w2-ro-empty-init',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outEmptyInit.bindingPatch ?? {},
    });
    const bothEmptyInit = planBoth({ caseDetail: savedEmptyInit.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothEmptyInit.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(bothEmptyInit.launch.sessionResetReason, 'observed_policy_drift');

    // 3. 跳过后运行期 config_option_update 真实漂移（即使随后切回 default）-> reserve/launch 双冷启
    const drvDrift = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-rt-drift',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }] },
          ],
          onPromptBeforeReply: (ch) => {
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 's-ro-rt-drift', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'accept-edits' } },
            });
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 's-ro-rt-drift', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'default' } },
            });
          },
        }),
    });
    const outRtDrift = await (
      await drvDrift.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium', mode: 'accept-edits' }))
    ).wait();
    assert.equal(outRtDrift.status, 'completed');
    const diagRtDrift = outRtDrift.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRtDrift.mode?.decision, 'readonly_skipped');
    assert.equal(diagRtDrift.mode?.runtimeDrifted, true);
    const savedRtDrift = persistAgyOutcome({
      reqId: 'req-w2-ro-rtdrift',
      access: 'read',
      purpose: 'consult',
      mode: 'accept-edits',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outRtDrift.bindingPatch ?? {},
    });
    const bothRtDrift = planBoth({ caseDetail: savedRtDrift.caseDetail, access: 'read', purpose: 'consult', mode: 'accept-edits' });
    assert.equal(bothRtDrift.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(bothRtDrift.launch.sessionResetReason, 'observed_policy_drift');

    // 4. 只读完成轮实际设值 rpc_failed（终值巧合等于请求值 auto）与 observed_mismatch -> 均落 observed_policy_drift
    const drvRpcFail = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-rpc-fail',
          setModeError: { code: -32002, message: 'mode set failed' },
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
        }),
    });
    const outRpcFail = await (
      await drvRpcFail.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outRpcFail.status, 'completed');
    const diagRpcFail = outRpcFail.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRpcFail.mode?.status, 'confirmed');
    assert.equal(diagRpcFail.mode?.observed, 'auto');
    assert.equal(diagRpcFail.mode?.decision, 'rpc_failed');
    const savedRpcFail = persistAgyOutcome({
      reqId: 'req-w2-ro-rpcfail',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outRpcFail.bindingPatch ?? {},
    });
    const bothRpcFail = planBoth({ caseDetail: savedRpcFail.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothRpcFail.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(bothRpcFail.launch.sessionResetReason, 'observed_policy_drift');

    const drvObsMismatch = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-ro-mismatch',
          setModeEcho: 'default',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
        }),
    });
    const outObsMismatch = await (
      await drvObsMismatch.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outObsMismatch.status, 'completed');
    assert.equal((outObsMismatch.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot).mode?.decision, 'observed_mismatch');
    const savedMismatch = persistAgyOutcome({
      reqId: 'req-w2-ro-mismatch',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outObsMismatch.bindingPatch ?? {},
    });
    const bothMismatch = planBoth({ caseDetail: savedMismatch.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothMismatch.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(bothMismatch.launch.sessionResetReason, 'observed_policy_drift');

    // 5. 正常 keep:true AGY 写 Worker 协商 applied 无漂移 -> 续问 stage:'single', access:'write' 正常 resume
    const drvWriteOk = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-wr-ok',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'plan' }] },
          ],
        }),
    });
    const outWriteOk = await (
      await drvWriteOk.start(makeCtx('agy-acp', { cwd: repoDir, access: 'write', purpose: 'implement', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outWriteOk.status, 'completed');
    const diagWriteOk = outWriteOk.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagWriteOk.mode?.decision, 'applied');
    assert.equal(diagWriteOk.mode?.runtimeDrifted, false);
    const savedWriteOk = persistAgyOutcome({
      reqId: 'req-w2-wr-ok',
      access: 'write',
      purpose: 'implement',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: outWriteOk.bindingPatch ?? {},
      isV6Worker: true,
    });
    const bothWriteOk = planBoth({ caseDetail: savedWriteOk.caseDetail, access: 'write', purpose: 'implement', isV6Worker: true });
    assert.equal(bothWriteOk.reserve.mode, 'resume');
    assert.equal(bothWriteOk.launch.mode, 'resume');

    // 6. 写轮启前设值 RPC 失败先落 blocked/mode_unsupported，下轮按 prior_blocked 冷启不进入漂移检查
    const repoDirFail = path.join(dir, 'repo-write-fail');
    fs.mkdirSync(repoDirFail, { recursive: true });
    const drvWriteFail = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-wr-fail',
          setModeError: { code: -32002, message: 'denied' },
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] },
          ],
        }),
    });
    const outWriteFail = await (
      await drvWriteFail.start(makeCtx('agy-acp', { cwd: repoDirFail, access: 'write', purpose: 'implement', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outWriteFail.status, 'blocked');
    assert.equal(outWriteFail.reason, 'mode_unsupported');
    assert.equal(outWriteFail.preStartBlocked, true);
    assert.equal((outWriteFail.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot).mode?.decision, 'rpc_failed');
    const savedWriteFail = persistAgyOutcome({
      reqId: 'req-w2-wr-fail',
      access: 'write',
      purpose: 'implement',
      status: 'blocked',
      reason: 'mode_unsupported',
      bindingPatch: outWriteFail.bindingPatch ?? {},
      isV6Worker: true,
      targetDir: repoDirFail,
    });
    const bothWriteFail = planBoth({ caseDetail: savedWriteFail.caseDetail, access: 'write', purpose: 'implement', isV6Worker: true, targetDir: repoDirFail });
    assert.equal(bothWriteFail.reserve.mode, 'seed');
    assert.equal(bothWriteFail.reserve.sessionResetReason, 'prior_blocked');
    assert.equal(bothWriteFail.launch.mode, 'seed');
    assert.equal(bothWriteFail.launch.sessionResetReason, 'prior_blocked');

    // 7. 历史旧行缺 decision 且无失配证据 -> reserve/launch 均保持 resume
    const savedLegacyOk = persistAgyOutcome({
      reqId: 'req-w2-legacy-ok',
      access: 'read',
      purpose: 'consult',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: { config: { observed: { model: 'gemini-helium' } } },
    });
    const bothLegacyOk = planBoth({ caseDetail: savedLegacyOk.caseDetail, access: 'read', purpose: 'consult' });
    assert.equal(bothLegacyOk.reserve.mode, 'resume');
    assert.equal(bothLegacyOk.launch.mode, 'resume');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 2（返工 #738）：单块 NDJSON 同批回包/通知时序与运行期可选列表刷新成对复用回归', async () => {
  const dir = makeTempDir('ovsr-w2-rework-738-');
  const dbPath = path.join(dir, 'state.sqlite');
  const worktreesDir = path.join(dir, 'worktrees');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(dbPath);

  const persistConsult = (reqId: string, bindingPatch: Record<string, unknown>) => {
    const startRes = store.startCase({
      requestId: reqId,
      instanceId: 'inst-w2-r',
      projectId: 'proj-w2-r',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: { cwd: repoDir, checkoutRoot: repoDir, checkoutKey: `nongit:${repoDir}`, repoKey: `nongit:${repoDir}`, cwdRel: '.', gitState: 'non_git' },
      title: 'w2 rework test',
      brief: 'test',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: JSON.stringify({ req: reqId }),
      ephemeral: false,
      inputPayload: { brief: 'test', ephemeral: false, model: 'gemini-helium', cwd: repoDir },
      executionSnapshot: { snapshotVersion: 1, adapter: 'agy-acp', model: 'gemini-helium', mode: 'auto' },
    });
    const agyDir = computePersistentGeminiDir(worktreesDir, startRes.caseId, 1);
    fs.mkdirSync(agyDir, { recursive: true });
    const fullBinding = {
      ...bindingPatch,
      acpSessionId: 'sess-w2-r',
      geminiDir: agyDir,
      fingerprint: buildSessionFingerprint({
        adapter: 'agy-acp',
        model: 'gemini-helium',
        thoughtLevel: null,
        mode: 'auto',
        access: 'read',
        cwd: repoDir,
      }),
    };
    store.markStarted({ runId: startRes.runId, instanceId: 'inst-w2-r', binding: fullBinding });
    store.commitRunSettlementAndAdvance({
      runId: startRes.runId,
      instanceId: 'inst-w2-r',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: fullBinding,
      result: { summary: 'completed' },
      stopEvidence: { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null },
    });
    const caseDetail = { ...store.queryCaseDetailAllPosts(startRes.caseId, { viewer: 'internal_gather' })!, template: 'consult' as const };
    const base = {
      store,
      caseDetail,
      runId: `run-next-${reqId}`,
      memberId: 'm1',
      adapter: 'agy-acp',
      access: 'read' as const,
      purpose: 'consult',
      model: 'gemini-helium',
      worktreesDir,
      runInput: { turnContext: { stage: 'consult' } },
    };
    return {
      reserve: planMemberSessionReuse({ ...base, phase: 'reserve' }),
      launch: planMemberSessionReuse({ ...base, phase: 'launch', cwd: repoDir }),
    };
  };

  try {
    // 阻塞 1a：只读轮单个 stdout chunk 内依次下发 set_config_option 回显 default + 通知切回 auto -> 保留 observed_mismatch 与 runtimeDrifted=true 并冷启
    const drvRoMask = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-ro-mask',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: { configId: 'mode', value: 'default' } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-ro-mask', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outRoMask = await (
      await drvRoMask.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outRoMask.status, 'completed');
    const diagRoMask = outRoMask.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRoMask.mode?.decision, 'observed_mismatch');
    assert.equal(diagRoMask.mode?.runtimeDrifted, true);
    assert.equal(diagRoMask.mode?.status, 'confirmed');
    const reuseRoMask = persistConsult('req-r738-ro-mask', outRoMask.bindingPatch ?? {});
    assert.equal(reuseRoMask.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(reuseRoMask.launch.sessionResetReason, 'observed_policy_drift');

    // 阻塞 1b：写轮同批回显 default + 通知切回 auto -> blocked/mode_unsupported + preStartBlocked，零 prompt 发送
    const methodsWrMask: string[] = [];
    const drvWrMask = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-wr-mask',
          methods: methodsWrMask,
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: { configId: 'mode', value: 'default' } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-wr-mask', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outWrMask = await (
      await drvWrMask.start(makeCtx('agy-acp', { cwd: repoDir, access: 'write', purpose: 'implement', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outWrMask.status, 'blocked');
    assert.equal(outWrMask.reason, 'mode_unsupported');
    assert.equal(outWrMask.preStartBlocked, true);
    assert.equal(methodsWrMask.includes('session/prompt'), false);
    assert.equal((outWrMask.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot).mode?.decision, 'observed_mismatch');

    // 阻塞 1c（相邻放行）：写轮回包确认 auto + 同批通知 auto -> 正常完成、applied、runtimeDrifted=false
    const drvWrOk = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-wr-ok',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: { configId: 'mode', value: 'auto' } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-wr-ok', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outWrOk = await (
      await drvWrOk.start(makeCtx('agy-acp', { cwd: repoDir, access: 'write', purpose: 'implement', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outWrOk.status, 'completed');
    const diagWrOk = outWrOk.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagWrOk.mode?.decision, 'applied');
    assert.equal(diagWrOk.mode?.runtimeDrifted, false);

    // 阻塞 1d：只读轮同批 auto -> default -> auto 漂移不得遗失 -> reserve/launch 双冷启
    const drvFlap = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-flap',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: { configId: 'mode', value: 'auto' } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-flap', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'default' } } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-flap', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outFlap = await (
      await drvFlap.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outFlap.status, 'completed');
    const diagFlap = outFlap.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagFlap.mode?.decision, 'applied');
    assert.equal(diagFlap.mode?.runtimeDrifted, true);
    const reuseFlap = persistConsult('req-r738-flap', outFlap.bindingPatch ?? {});
    assert.equal(reuseFlap.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(reuseFlap.launch.sessionResetReason, 'observed_policy_drift');

    // 阻塞 2a：只读协商时列表仅含 default/plan/accept-edits 且当前为 default；运行期刷新列表纳入 auto 但实测仍保持 default -> reserve/launch 双 resume
    const drvRefreshKeep = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-refresh-keep',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }] },
          ],
          onPromptBeforeReply: (ch) => {
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-refresh-keep',
                update: {
                  sessionUpdate: 'config_option_update',
                  configId: 'mode',
                  currentValue: 'default',
                  options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }],
                },
              },
            });
          },
        }),
    });
    const outRefreshKeep = await (
      await drvRefreshKeep.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outRefreshKeep.status, 'completed');
    const diagRefreshKeep = outRefreshKeep.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRefreshKeep.mode?.decision, 'readonly_option_unsupported');
    assert.equal(diagRefreshKeep.mode?.runtimeDrifted, false);
    assert.equal(diagRefreshKeep.mode?.status, 'mismatch');
    const reuseRefreshKeep = persistConsult('req-r738-refresh-keep', outRefreshKeep.bindingPatch ?? {});
    assert.equal(reuseRefreshKeep.reserve.mode, 'resume');
    assert.equal(reuseRefreshKeep.launch.mode, 'resume');

    // 阻塞 2b（相邻冷启）：运行期刷新列表纳入 auto 且实测 mode 切换为 auto -> runtimeDrifted=true，reserve/launch 双冷启
    const drvRefreshSwitch = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-refresh-switch',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }] },
          ],
          onPromptBeforeReply: (ch) => {
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-refresh-switch',
                update: {
                  sessionUpdate: 'config_option_update',
                  configId: 'mode',
                  currentValue: 'auto',
                  options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }],
                },
              },
            });
          },
        }),
    });
    const outRefreshSwitch = await (
      await drvRefreshSwitch.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outRefreshSwitch.status, 'completed');
    const diagRefreshSwitch = outRefreshSwitch.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRefreshSwitch.mode?.decision, 'readonly_option_unsupported');
    assert.equal(diagRefreshSwitch.mode?.runtimeDrifted, true);
    const reuseRefreshSwitch = persistConsult('req-r738-refresh-switch', outRefreshSwitch.bindingPatch ?? {});
    assert.equal(reuseRefreshSwitch.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(reuseRefreshSwitch.launch.sessionResetReason, 'observed_policy_drift');

    // 二轮返工 #743-1：写轮初始 default，请求 auto，设值回包空对象 {}，同批随后通知确认 auto -> 允许正常完成
    const drvWrEmptyAck = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-wr-empty',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-wr-empty', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outWrEmptyAck = await (
      await drvWrEmptyAck.start(makeCtx('agy-acp', { cwd: repoDir, access: 'write', purpose: 'implement', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outWrEmptyAck.status, 'completed');
    const diagWrEmptyAck = outWrEmptyAck.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagWrEmptyAck.mode?.decision, 'applied');
    assert.equal(diagWrEmptyAck.mode?.runtimeDrifted, false);
    assert.equal(diagWrEmptyAck.mode?.observed, 'auto');

    // 二轮返工 #743-2：只读轮初始 auto，设值 RPC 返回错误，同批随后通知 default -> auto -> 同步保留 rpc_failed + runtimeDrifted=true
    const drvRpcErrFlap = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-chunk-rpc-err-flap',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] },
          ],
          onSetModeRaw: (ch, id) => {
            ch.sendRaw(
              `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'rejected' } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-rpc-err-flap', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'default' } } })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-chunk-rpc-err-flap', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'auto' } } })}\n`,
            );
            return true;
          },
        }),
    });
    const outRpcErrFlap = await (
      await drvRpcErrFlap.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium' }))
    ).wait();
    assert.equal(outRpcErrFlap.status, 'completed');
    const diagRpcErrFlap = outRpcErrFlap.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagRpcErrFlap.mode?.decision, 'rpc_failed');
    assert.equal(diagRpcErrFlap.mode?.runtimeDrifted, true);
    assert.equal(diagRpcErrFlap.mode?.status, 'confirmed');
    const reuseRpcErrFlap = persistConsult('req-r743-rpc-err-flap', outRpcErrFlap.bindingPatch ?? {});
    assert.equal(reuseRpcErrFlap.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(reuseRpcErrFlap.launch.sessionResetReason, 'observed_policy_drift');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3：agy-acp mode:null host_default_preserved 复用、运行期漂移冷启、auto↔null 与旧快照 execution.mode=null 触发 fingerprint_changed', async () => {
  const dir = makeTempDir('ovsr-w3-mode-null-reuse-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  const dbPath = path.join(dir, 'state.sqlite');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const store = await openStore(dbPath);
  const wsProbe = {
    cwd: repoDir,
    checkoutRoot: repoDir,
    checkoutKey: `nongit:${repoDir}`,
    repoKey: `nongit:${repoDir}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  };

  const persistConsultRun = (params: {
    readonly reqId: string;
    readonly mode?: string | null;
    readonly bindingPatch: Record<string, unknown>;
    readonly executionSnapshot?: Record<string, unknown>;
    readonly access?: 'read' | 'write';
    readonly purpose?: string;
    readonly inputMode?: string | null;
  }) => {
    const access = params.access ?? 'read';
    const purpose = params.purpose ?? 'consult';
    const opened = store.openV6Room({
      requestId: params.reqId,
      instanceId: 'inst-w3-null',
      projectId: 'proj-w3-null',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: wsProbe,
      brief: 'Wave 3 mode:null reuse test',
      members: [
        {
          id: 'm1',
          role: 'advisor',
          access,
          purpose,
          profile: 'agy-acp',
          adapter: 'agy-acp',
          model: 'gemini-helium',
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          ...(params.executionSnapshot ? { executionSnapshot: params.executionSnapshot } : {}),
        },
      ],
    });
    const runId = opened.runIds[0]!;
    const caseDetail0 = store.queryCaseDetailAllPosts(opened.caseId, { viewer: 'internal_gather' })!;
    const fp =
      params.bindingPatch['fingerprint'] ??
      (params.inputMode === null
        ? buildSessionFingerprint({ adapter: 'agy-acp', model: 'gemini-helium', mode: null, access, cwd: repoDir })
        : undefined);
    const fullBinding: Record<string, unknown> = {
      ...params.bindingPatch,
      ...(fp ? { fingerprint: fp } : {}),
    };
    const sessDir = computePersistentGeminiDir(worktreesDir, opened.caseId, 1);
    fs.mkdirSync(sessDir, { recursive: true });
    store.markStarted({
      runId,
      instanceId: 'inst-w3-null',
      binding: { ...fullBinding, geminiDir: sessDir },
    });
    store.commitRunSettlementAndAdvance({
      runId,
      instanceId: 'inst-w3-null',
      status: 'completed',
      reason: 'end_turn',
      bindingPatch: { ...fullBinding, geminiDir: sessDir },
    });
    return { caseId: opened.caseId, runId, caseDetail: store.queryCaseDetailAllPosts(opened.caseId, { viewer: 'internal_gather' })! ?? caseDetail0 };
  };

  const planBoth = (params: {
    readonly caseDetail: ReturnType<typeof store.queryCaseDetailAllPosts> & {};
    readonly mode?: string | null;
    readonly access?: 'read' | 'write';
    readonly purpose?: string;
  }) => {
    const base = {
      store,
      caseDetail: params.caseDetail,
      runId: `run-next-${params.caseDetail.caseId}`,
      memberId: 'm1',
      adapter: 'agy-acp',
      access: params.access ?? ('read' as const),
      purpose: params.purpose ?? 'consult',
      slotIndex: 1,
      model: 'gemini-helium',
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      worktreesDir,
      runInput: { turnContext: { stage: 'consult' } },
    };
    return {
      reserve: planMemberSessionReuse({ ...base, phase: 'reserve' }),
      launch: planMemberSessionReuse({ ...base, phase: 'launch', cwd: repoDir }),
    };
  };

  try {
    // 1. 显式 mode:null 正常完成 -> host_default_preserved + runtimeDrifted=false -> reserve/launch 双 resume
    const setModes1: string[] = [];
    const drvNull = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-w3-null-ok',
          setModeValues: setModes1,
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] },
          ],
        }),
    });
    const outNull = await (
      await drvNull.start(makeCtx('agy-acp', { cwd: repoDir, access: 'read', purpose: 'consult', model: 'gemini-helium', mode: null }))
    ).wait();
    assert.equal(outNull.status, 'completed');
    assert.deepEqual(setModes1, []);
    const diagNull = outNull.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagNull.mode?.requested, null);
    assert.equal(diagNull.mode?.observed, 'default');
    assert.equal(diagNull.mode?.decision, 'host_default_preserved');
    assert.equal(diagNull.mode?.runtimeDrifted, false);
    const savedNull = persistConsultRun({
      reqId: 'req-w3-null-ok',
      mode: null,
      inputMode: null,
      bindingPatch: outNull.bindingPatch ?? {},
    });
    const reuseNull = planBoth({ caseDetail: savedNull.caseDetail, mode: null });
    assert.equal(reuseNull.reserve.mode, 'resume');
    assert.equal(reuseNull.launch.mode, 'resume');

    // 2. mode:null -> 省略（'auto'）切换 -> launch 必命中 fingerprint_changed 冷启
    const switchNullToAuto = planBoth({ caseDetail: savedNull.caseDetail });
    assert.equal(switchNullToAuto.reserve.mode, 'seed');
    assert.equal(switchNullToAuto.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(switchNullToAuto.launch.mode, 'seed');
    assert.equal(switchNullToAuto.launch.sessionResetReason, 'fingerprint_changed');

    // 3. mode:null 后运行期 config_option_update 漂移 -> reserve/launch 双 observed_policy_drift 冷启
    const drvNullDrift = createAgyAcpDriver({
      baseTempDir: worktreesDir,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () =>
        makeAcpChild({
          sessionId: 's-w3-null-drift',
          configOptions: [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
          ],
          onPromptBeforeReply: (ch) => {
            ch.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 's-w3-null-drift', update: { sessionUpdate: 'config_option_update', configId: 'mode', currentValue: 'plan' } },
            });
          },
        }),
    });
    const outNullDrift = await (
      await drvNullDrift.start(makeCtx('agy-acp', { cwd: repoDir, access: 'write', purpose: 'implement', model: 'gemini-helium', mode: null }))
    ).wait();
    assert.equal(outNullDrift.status, 'completed');
    assert.ok(((outNullDrift.result?.['warnings'] as string[]) ?? []).includes('write_host_mode_plan'), '运行期切至 plan 亦须记录 write_host_mode_plan');
    const diagNullDrift = outNullDrift.bindingPatch?.['configDiagnostics'] as ConfigDiagnosticsSnapshot;
    assert.equal(diagNullDrift.mode?.decision, 'host_default_preserved');
    assert.equal(diagNullDrift.mode?.runtimeDrifted, true);
    const savedNullDrift = persistConsultRun({
      reqId: 'req-w3-null-drift',
      mode: null,
      inputMode: null,
      bindingPatch: outNullDrift.bindingPatch ?? {},
    });
    const reuseNullDrift = planBoth({ caseDetail: savedNullDrift.caseDetail, mode: null });
    assert.equal(reuseNullDrift.reserve.mode, 'seed');
    assert.equal(reuseNullDrift.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(reuseNullDrift.launch.mode, 'seed');
    assert.equal(reuseNullDrift.launch.sessionResetReason, 'observed_policy_drift');

    // 4. 升级前旧快照（execution.mode === null 且无 members.mode / input.mode / host_default_preserved 依据）按 'auto' 解释 -> 新轮 mode:null 命中 fingerprint_changed
    const savedLegacyNullExec = persistConsultRun({
      reqId: 'req-w3-legacy-null-exec',
      executionSnapshot: { snapshotVersion: 1, model: 'gemini-helium', mode: null },
      bindingPatch: {
        acpSessionId: 's-w3-legacy-null',
        config: { requested: { mode: 'auto' }, observed: { mode: 'auto' } },
        configDiagnostics: { mode: { requested: 'auto', observed: 'auto', status: 'confirmed' } },
      },
    });
    const legacyToNull = planBoth({ caseDetail: savedLegacyNullExec.caseDetail, mode: null });
    assert.equal(legacyToNull.reserve.mode, 'seed');
    assert.equal(legacyToNull.reserve.sessionResetReason, 'observed_policy_drift');
    assert.equal(legacyToNull.launch.mode, 'seed');
    assert.equal(legacyToNull.launch.sessionResetReason, 'fingerprint_changed');

    // 4b. 即使旧指纹意外含 fp.mode: null 但无任何显式 null 语义依据，亦保守按 'auto' 兼容
    const savedLegacyFpNull = persistConsultRun({
      reqId: 'req-w3-legacy-fp-null',
      executionSnapshot: { snapshotVersion: 1, model: 'gemini-helium', mode: null },
      bindingPatch: {
        acpSessionId: 's-w3-legacy-fp-null',
        fingerprint: {
          adapter: 'agy-acp',
          model: 'gemini-helium',
          thoughtLevel: null,
          mode: null,
          access: 'read',
          cwdFolded: buildSessionFingerprint({ adapter: 'agy-acp', model: 'gemini-helium', mode: 'auto', access: 'read', cwd: repoDir }).cwdFolded,
        },
      },
    });
    const legacyFpToNull = planBoth({ caseDetail: savedLegacyFpNull.caseDetail, mode: null });
    assert.equal(legacyFpToNull.launch.sessionResetReason, 'fingerprint_changed');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
