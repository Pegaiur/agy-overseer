// tests/integration/wave4a-review-regressions.test.ts — Wave 4A 盲审 B1-B6 独立回归套件

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  JsonRpcError,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
  isCodexModelRejectedError,
  isCodexParamUnsupportedError,
} from '@ovsr/drivers';
import { checkPriorObservedPolicyDrift } from '../../packages/sidecar/src/session-reuse-helpers.ts';
import type { RunDetailView } from '@ovsr/store';
import { createInProcessChild } from '../support/in-process-child.ts';

function makeCtx(
  adapter: 'agy-acp' | 'codex-gpt' | 'hermes-acp',
  overrides: Partial<DriverStartContextPort> = {},
): DriverStartContextPort {
  return {
    runId: `run-${adapter}-w4a-rev`,
    instanceId: 'inst-w4a-rev',
    caseId: 'case-w4a-rev',
    segment: 1,
    memberId: 'm1',
    role: adapter === 'codex-gpt' ? 'gpt' : adapter === 'hermes-acp' ? 'hermes' : 'acp',
    adapter,
    purpose: 'review',
    access: 'read',
    brief: 'wave4a review regression',
    ephemeralTriState: 'persistent',
    ephemeral: false,
    cwd: process.cwd(),
    ...overrides,
  };
}

test('Wave 4A B1：Codex 仅在目标只读参数被明确拒绝时降级重发，无关参数 -32602 与普通错误绝不去掉只读参数重发', async () => {
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, 'invalid params: unsupported effort'), 'sandbox'), false);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32000, 'internal failure: unknown field model'), 'sandbox'), false);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, "unknown field 'effort', expected one of 'threadId', 'input', 'sandboxPolicy'"), 'sandboxPolicy'), false);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, "unknown field 'effort', expected one of 'cwd', 'sandbox'"), 'sandbox'), false);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, 'invalid params: unknown field sandbox'), 'sandbox'), true);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, 'invalid params: unknown field sandboxPolicy'), 'sandbox'), false);
  assert.equal(isCodexParamUnsupportedError(new JsonRpcError(-32602, 'invalid params: unknown field sandboxPolicy'), 'sandboxPolicy'), true);

  assert.equal(isCodexModelRejectedError(new JsonRpcError(-32601, 'Method not found')), false);
  assert.equal(isCodexModelRejectedError(new JsonRpcError(-32602, 'invalid params: model unsupported')), true);
  assert.equal(isCodexModelRejectedError(new JsonRpcError(-32000, "Model 'foo' is not supported")), true);
  assert.equal(isCodexModelRejectedError(new JsonRpcError(-32602, "Invalid effort 'high' for model 'foo'"), { requestedEffort: 'high' }), false);
  assert.equal(isCodexModelRejectedError(new JsonRpcError(-32602, "Invalid effort 'high' for model 'foo'")), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-b1-'));
  try {
    let startCalls = 0;
    const drvStart = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') {
            startCalls += 1;
            api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid params: unsupported effort' } });
          }
        }).proc,
    });
    const outStart = await (
      await drvStart.start(makeCtx('codex-gpt', { cwd: dir, access: 'read', thoughtLevel: 'ultra' }))
    ).wait();
    assert.equal(startCalls, 1, '无关参数 effort 报错严禁去掉 sandbox 重发 thread/start');
    assert.equal(outStart.status, 'failed');

    let turnStartCalls = 0;
    const drvTurn = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'thread/resume') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b1', sandbox: { type: 'workspaceWrite' } } } });
          else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b1', turns: [] } } });
          else if (m === 'turn/start') {
            turnStartCalls += 1;
            api.send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'internal failure: unknown field model' } });
          }
        }).proc,
    });
    const outTurn = await (
      await drvTurn.start(makeCtx('codex-gpt', { cwd: dir, access: 'read', threadId: 'thr-b1' }))
    ).wait();
    assert.equal(turnStartCalls, 1, '无关模型/服务端错误严禁去掉 sandboxPolicy 重发 turn/start');
    assert.equal(outTurn.status, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4A B2 & B6：AGY 只读绝不下发 plan/default；写模式不支持将 workers.json 指引置于前部不被 512 字符截断丢失', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-b2b6-'));
  try {
    for (const forbiddenMode of ['plan', 'default'] as const) {
      const setModeValues: string[] = [];
      const drvRead = createAgyAcpDriver({
        executable: '/mock/agy',
        resolveExe: () => '/mock/agy',
        rpcTimeoutMs: 2_000,
        spawnFn: () =>
          createInProcessChild((msg, api) => {
            const m = String(msg['method'] ?? '');
            const id = msg['id'];
            if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
            else if (m === 'session/new') {
              api.send({
                jsonrpc: '2.0',
                id,
                result: {
                  sessionId: `s-${forbiddenMode}`,
                  configOptions: [
                    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                    { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'plan' }, { value: 'default' }] },
                  ],
                },
              });
            } else if (m === 'session/set_config_option') {
              const p = (msg['params'] as Record<string, unknown>) ?? {};
              if (p['configId'] === 'mode') setModeValues.push(String(p['value']));
              api.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], currentValue: p['value'] } });
            } else if (m === 'session/prompt') {
              api.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${forbiddenMode}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'readonly ok' } } } });
              api.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            }
          }).proc,
      });
      const out = await (
        await drvRead.start(makeCtx('agy-acp', { cwd: dir, access: 'read', model: 'gemini-4-neon', mode: forbiddenMode }))
      ).wait();
      assert.equal(out.status, 'completed');
      assert.deepEqual(setModeValues, [], `只读路径绝不可主动下发 mode=${forbiddenMode}`);
      const warnings = (out.result?.['warnings'] as string[]) ?? [];
      assert.ok(warnings.includes('readonly_policy_unverified'));
      assert.ok(warnings.includes(`readonly_mode_override_skipped:${forbiddenMode}`));
    }

    // B6：36 个长模式名时，workers.json 配置指引必须位于前 512 字符内
    const longModes = Array.from({ length: 36 }, (_, i) => ({
      value: `very-long-host-mode-identifier-option-${String(i + 1).padStart(2, '0')}`,
    }));
    const drvWrite = createAgyAcpDriver({
      executable: '/mock/agy',
      resolveExe: () => '/mock/agy',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
          else if (m === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 's-b6',
                configOptions: [
                  { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                  { id: 'mode', currentValue: longModes[0]!.value, options: longModes },
                ],
              },
            });
          } else if (m === 'session/set_config_option') {
            const p = (msg['params'] as Record<string, unknown>) ?? {};
            api.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], currentValue: p['value'] } });
          }
        }).proc,
    });
    const outB6 = await (
      await drvWrite.start(makeCtx('agy-acp', { cwd: dir, access: 'write', purpose: 'implement', model: 'gemini-4-neon', mode: 'auto' }))
    ).wait();
    assert.equal(outB6.status, 'blocked');
    assert.equal(outB6.reason, 'mode_unsupported');
    assert.equal(outB6.preStartBlocked, true);
    const guideIdx = (outB6.message ?? '').indexOf('workers.json');
    assert.ok(guideIdx >= 0 && guideIdx < 200, `workers.json 指引应前置避免 512 字符截断丢失（实际位置=${guideIdx}）`);

    // B6 反例：set_config_option(mode) 抛出超长 RPC 错误时，workers.json 指引仍位于前 200 字符内
    const drvWriteErr = createAgyAcpDriver({
      executable: '/mock/agy',
      resolveExe: () => '/mock/agy',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
          else if (m === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 's-b6-err',
                configOptions: [
                  { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                  { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] },
                ],
              },
            });
          } else if (m === 'session/set_config_option') {
            const p = (msg['params'] as Record<string, unknown>) ?? {};
            if (p['configId'] === 'mode') {
              api.send({ jsonrpc: '2.0', id, error: { code: -32000, message: `host-error-${'x'.repeat(1200)}` } });
            } else {
              api.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], currentValue: p['value'] } });
            }
          }
        }).proc,
    });
    const outB6Err = await (
      await drvWriteErr.start(makeCtx('agy-acp', { cwd: dir, access: 'write', purpose: 'implement', model: 'gemini-4-neon', mode: 'auto' }))
    ).wait();
    assert.equal(outB6Err.status, 'blocked');
    assert.equal(outB6Err.reason, 'mode_unsupported');
    const errGuideIdx = (outB6Err.message ?? '').indexOf('workers.json');
    assert.ok(errGuideIdx >= 0 && errGuideIdx < 200, `RPC 超长报错时 workers.json 指引仍应前置（实际位置=${errGuideIdx}）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4A B3 & B5：Codex 续聊无观测时明确拒绝模型必阻断；新建只读线程返回 workspaceWrite 必阻断；只读历史策略漂移拦截复挂但不误杀正常续聊基线', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-b3b5-'));
  try {
    // B3：续聊无 observed.model，thread/settings/update 明确返回 -32602 model unsupported -> 必须阻断 model_unavailable
    const drvB3 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'thread/resume') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3' } } });
          else if (m === 'thread/settings/update') api.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'model unsupported' } });
          else if (m === 'thread/read') api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b3', turns: [] } } });
        }).proc,
    });
    const outB3 = await (
      await drvB3.start(makeCtx('codex-gpt', { cwd: dir, access: 'write', purpose: 'implement', threadId: 'thr-b3', model: 'nonexistent-model' }))
    ).wait();
    assert.equal(outB3.status, 'blocked');
    assert.equal(outB3.reason, 'model_unavailable');
    assert.equal(outB3.preStartBlocked, true);

    // B5：新建只读线程未降级却实测返回 workspaceWrite -> 启前阻断 readonly_policy_downgrade_failed
    const drvB5 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: {} });
          else if (m === 'project/list') api.send({ jsonrpc: '2.0', id, result: { data: [] } });
          else if (m === 'thread/start') {
            api.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-b5', sandbox: { type: 'workspaceWrite' } } } });
          }
        }).proc,
    });
    const outB5 = await (
      await drvB5.start(makeCtx('codex-gpt', { cwd: dir, access: 'read' }))
    ).wait();
    assert.equal(outB5.status, 'blocked');
    assert.equal(outB5.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outB5.preStartBlocked, true);

    // B5 复用漂移检查：只读历史含 sandbox.status='mismatch' 触发 observed_policy_drift；正常续聊基线 status='unverified' 不误判
    const makePrior = (sandboxStatus: string): RunDetailView =>
      ({
        runId: 'run-prior',
        binding: {
          observed: { sandbox: 'workspaceWrite', sandboxDetail: { mode: 'workspace-write', rawType: 'workspaceWrite' } },
          configDiagnostics: { sandbox: { requested: 'read-only', observed: 'workspaceWrite', status: sandboxStatus } },
        },
      }) as unknown as RunDetailView;
    assert.equal(
      checkPriorObservedPolicyDrift({ prior: makePrior('mismatch'), adapter: 'codex-gpt', access: 'read' }),
      'observed_policy_drift',
    );
    assert.equal(
      checkPriorObservedPolicyDrift({ prior: makePrior('unverified'), adapter: 'codex-gpt', access: 'read' }),
      null,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4A B4 & B6：Hermes 终核锁定已协商 provider:model 防止跨提供商漂移，且多义性错误候选按 32 项裁剪', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-b4b6-'));
  try {
    // B4：协商锁定 a:foo，onBeforeSend 窗口宿主切为 b:foo 且移除 a:foo -> 终核阻断 model_unavailable
    let sendDriftUpdate: (() => void) | null = null;
    const drvDrift = createHermesAcpDriver({
      executable: '/mock/hermes',
      resolveExe: () => '/mock/hermes',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
          else if (m === 'session/new') {
            sendDriftUpdate = () => {
              api.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'h-b4',
                  update: {
                    sessionUpdate: 'config_option_update',
                    configOptions: [
                      { id: 'model', currentValue: 'b:foo', options: [{ value: 'b:foo' }] },
                      { id: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'workspace_session' }] },
                    ],
                  },
                },
              });
            };
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'h-b4',
                configOptions: [
                  { id: 'model', currentValue: 'a:foo', options: [{ value: 'a:foo' }] },
                  { id: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'workspace_session' }] },
                ],
              },
            });
          } else if (m === 'session/set_config_option') {
            const p = (msg['params'] as Record<string, unknown>) ?? {};
            api.send({ jsonrpc: '2.0', id, result: { configId: p['configId'], currentValue: p['value'] } });
          }
        }).proc,
    });
    const outDrift = await (
      await drvDrift.start(
        makeCtx('hermes-acp', {
          cwd: dir,
          access: 'write',
          purpose: 'implement',
          model: 'foo',
          hooks: {
            async onBeforeSend() {
              sendDriftUpdate?.();
              await new Promise((r) => setTimeout(r, 20));
            },
          },
        }),
      )
    ).wait();
    assert.equal(outDrift.status, 'blocked');
    assert.equal(outDrift.reason, 'model_unavailable');
    assert.equal(outDrift.preStartBlocked, true);

    // B6：35 个多义候选在错误消息中裁剪至 32 项（绝不原样拼接全部 35 项）
    const manyModels = Array.from({ length: 35 }, (_, i) => ({ value: `p${i + 1}:shared-model` }));
    const drvAmb = createHermesAcpDriver({
      executable: '/mock/hermes',
      resolveExe: () => '/mock/hermes',
      rpcTimeoutMs: 2_000,
      spawnFn: () =>
        createInProcessChild((msg, api) => {
          const m = String(msg['method'] ?? '');
          const id = msg['id'];
          if (m === 'initialize') api.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
          else if (m === 'session/new') {
            api.send({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'h-amb',
                configOptions: [{ id: 'model', currentValue: 'p1:shared-model', options: manyModels }],
              },
            });
          }
        }).proc,
    });
    const outAmb = await (
      await drvAmb.start(makeCtx('hermes-acp', { cwd: dir, access: 'write', purpose: 'implement', model: 'shared-model' }))
    ).wait();
    assert.equal(outAmb.status, 'blocked');
    assert.equal(outAmb.reason, 'model_unavailable');
    assert.ok((outAmb.message ?? '').includes('等共 35 项'));
    assert.equal((outAmb.message ?? '').includes('p35:shared-model'), false, '超出 32 项的候选不得泄漏至错误消息');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
