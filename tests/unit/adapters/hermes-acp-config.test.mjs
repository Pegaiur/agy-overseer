// Hermes ACP 配置回归单测：H2 模型唯一后缀与歧义、H3 session/resume 历史回放隔离与 M1、H4 审批策略与 B1 只读降权。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHermesAcp } from '../../../src/adapters/hermes-acp.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';

const okProbe = async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] });

test('1. 回归 H2：Hermes 模型精确匹配、唯一后缀匹配零 config_drift、跨 provider 歧义告警与显式不匹配绝不换源', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-h2-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  async function runScenario({ runId, requestedModel, choices, initialValue = 'init:model', ignoreSet = false }) {
    const setCalls = [];
    let currentModel = initialValue;
    const drv = createHermesAcp({
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: `s-${runId}`, configOptions: [{ id: 'model', currentValue: currentModel, options: choices.map((value) => ({ value })) }] },
          });
        } else if (msg.method === 'session/set_config_option') {
          setCalls.push(msg.params);
          if (!ignoreSet) currentModel = msg.params.value;
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: [{ id: 'model', currentValue: currentModel, options: choices.map((value) => ({ value })) }] },
          });
        } else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const out = await drv.start({
      runId,
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      executionProfile: { workerId: 'custom-hermes', model: requestedModel },
      input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'check model' },
    }, createAcpRecorder().ctx).done;
    return { out, setCalls };
  }

  const exact = await runScenario({ runId: 'h2-exact', requestedModel: 'deepseek:deepseek-flash', choices: ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview'] });
  assert.equal(exact.out.status, 'completed');
  assert.equal(exact.setCalls.length, 1);
  assert.equal(exact.setCalls[0].value, 'deepseek:deepseek-flash');
  assert.equal(exact.out.binding.observed.model, 'deepseek:deepseek-flash');
  assert.equal(exact.out.result.warnings.includes('config_drift'), false);
  assert.equal(exact.out.result.warnings.includes('model_ambiguous'), false);

  const uniqueSuffix = await runScenario({ runId: 'h2-suffix', requestedModel: 'deepseek-flash', choices: ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview'] });
  assert.equal(uniqueSuffix.out.status, 'completed');
  assert.equal(uniqueSuffix.setCalls.length, 1);
  assert.equal(uniqueSuffix.setCalls[0].value, 'deepseek:deepseek-flash');
  assert.equal(uniqueSuffix.out.binding.observed.model, 'deepseek:deepseek-flash');
  assert.equal(uniqueSuffix.out.result.warnings.includes('config_drift'), false);
  assert.equal(uniqueSuffix.out.result.warnings.includes('model_ambiguous'), false);

  const ignoredSuffix = await runScenario({ runId: 'h2-suffix-ignored', requestedModel: 'deepseek-flash', choices: ['deepseek:deepseek-flash', 'other:other-model'], initialValue: 'other:other-model', ignoreSet: true });
  assert.equal(ignoredSuffix.setCalls.length, 1);
  assert.equal(ignoredSuffix.out.result.warnings.includes('config_drift'), true);

  const ambiguous = await runScenario({ runId: 'h2-ambig', requestedModel: 'deepseek-flash', choices: ['deepseek:deepseek-flash', 'openrouter:deepseek-flash'], initialValue: 'deepseek:deepseek-flash' });
  assert.equal(ambiguous.setCalls.length, 0);
  assert.equal(ambiguous.out.result.warnings.includes('model_ambiguous'), true);
  assert.equal(ambiguous.out.result.warnings.includes('config_drift'), true);

  const wrongProvider = await runScenario({ runId: 'h2-wrong-prov', requestedModel: 'deepseek:deepseek-flash', choices: ['openrouter:deepseek-flash'], initialValue: 'openrouter:deepseek-flash' });
  assert.equal(wrongProvider.setCalls.length, 0);
  assert.equal(wrongProvider.out.result.warnings.includes('model_ambiguous'), false);
  assert.equal(wrongProvider.out.result.warnings.includes('config_drift'), true);
});

test('2. 回归 H3 & M1：session/resume 历史回放完全隔离但保留 config_option_update（含 resume 响应前下发）', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-h3-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  const out = await createHermesAcp({
    probeExe: okProbe,
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/resume') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_HISTORY_REPLY\n```ovsr-action\n{"action":"ask_human","question":"OLD"}\n```' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc-1', title: 'OLD_TOOL', status: 'completed' } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h3-res', configOptions: [{ id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] }] } });
      } else if (msg.method === 'session/set_config_option') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_BETWEEN_RPC_REPLY' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc-2', title: 'OLD_TOOL_2', status: 'completed' } } });
        io.sendToAdapter({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'h3-res',
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                { id: 'model', currentValue: 'deepseek:deepseek-v4-pro', options: [{ value: 'deepseek:deepseek-v4-pro' }] },
                { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'high' }] },
              ],
            },
          },
        });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'new-tc-1', title: 'NEW_TOOL', status: 'completed' } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FRESH_CURRENT_REPLY' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  }).start({
    runId: 'h3-run',
    runsDir,
    resumeSessionId: 'h3-res',
    executionProfile: { workerId: 'custom-hermes', effort: 'high' },
    project: { projectId: 'p1', root: projRoot },
    input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'new turn' },
  }, createAcpRecorder().ctx).done;

  assert.equal(out.status, 'completed');
  const reportText = fs.readFileSync(out.result.reportPath, 'utf8');
  assert.equal(reportText, 'FRESH_CURRENT_REPLY');
  assert.equal(reportText.includes('OLD_HISTORY_REPLY'), false);
  assert.equal(reportText.includes('OLD_BETWEEN_RPC_REPLY'), false);
  assert.equal(reportText.includes('ovsr-action'), false);
  assert.deepEqual(out.result.toolEvents.map((ev) => ev.id), ['new-tc-1']);
  assert.equal(out.binding.observed.model, 'deepseek:deepseek-v4-pro');
  assert.equal(out.binding.observed.thoughtLevel, 'high');

  const preResumeSetCalls = [];
  let preModel = 'deepseek:deepseek-flash';
  let prePolicy = 'workspace_session';
  const makePreOpts = () => [
    { id: 'model', currentValue: preModel, options: [{ value: 'deepseek:deepseek-flash' }, { value: 'deepseek:deepseek-v4-pro' }] },
    { id: 'edit_approval_policy', currentValue: prePolicy, options: [{ value: 'ask' }, { value: 'workspace_session' }] },
  ];
  const outPre = await createHermesAcp({
    probeExe: okProbe,
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/resume') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-pre', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRE_RESUME_HISTORY' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-pre', update: { sessionUpdate: 'config_option_update', configOptions: makePreOpts() } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h3-pre' } });
      } else if (msg.method === 'session/set_config_option') {
        preResumeSetCalls.push(msg.params);
        if (msg.params.configId === 'model') preModel = msg.params.value;
        if (msg.params.configId === 'edit_approval_policy') prePolicy = msg.params.value;
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makePreOpts() } });
      } else if (msg.method === 'session/prompt') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h3-pre', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRE_RESUME_OK' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  }).start({
    runId: 'h3-pre-run',
    runsDir,
    resumeSessionId: 'h3-pre',
    executionProfile: { workerId: 'custom-hermes', model: 'deepseek-v4-pro' },
    project: { projectId: 'p1', root: projRoot },
    input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'verify pre-resume config' },
  }, createAcpRecorder().ctx).done;
  assert.equal(outPre.status, 'completed');
  assert.equal(fs.readFileSync(outPre.result.reportPath, 'utf8'), 'PRE_RESUME_OK');
  assert.deepEqual(preResumeSetCalls.map((c) => [c.configId, c.value]), [['model', 'deepseek:deepseek-v4-pro'], ['edit_approval_policy', 'ask']]);
  assert.equal(outPre.binding.observed.model, 'deepseek:deepseek-v4-pro');
  assert.equal(outPre.binding.observed.mode, 'ask');
});

test('3. 回归 H4 & B1：Hermes edit_approval_policy / reasoning_effort 八场景（含只读降权失败阻断）', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-h4-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  async function runPolicyScenario({
    runId,
    resumeSessionId = false,
    initialPolicy = 'ask',
    initialEffort = 'medium',
    policyOptionValues = ['ask', 'workspace_session'],
    downgradeBehavior = 'apply',
    spec,
  }) {
    const setCalls = [];
    let promptCalled = false;
    let policy = initialPolicy;
    let effort = initialEffort;
    const makeOpts = () => [
      { id: 'reasoning_effort', currentValue: effort, options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      { id: 'edit_approval_policy', currentValue: policy, options: policyOptionValues.map((value) => ({ value })) },
    ];
    const out = await createHermesAcp({
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new' || msg.method === 'session/resume') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s-${runId}`, configOptions: makeOpts() } });
        else if (msg.method === 'session/set_config_option') {
          setCalls.push(msg.params);
          if (msg.params.configId === 'edit_approval_policy' && msg.params.value === 'ask') {
            if (downgradeBehavior === 'rpc_error') {
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'policy locked' } });
              return;
            }
            if (downgradeBehavior === 'ignore') {
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
              return;
            }
          }
          if (msg.params.configId === 'edit_approval_policy') policy = msg.params.value;
          if (msg.params.configId === 'reasoning_effort') effort = msg.params.value;
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
        } else if (msg.method === 'session/prompt') {
          promptCalled = true;
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'config_option_update', reasoning_effort: effort, edit_approval_policy: policy } } });
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    }).start({
      runId,
      runsDir,
      resumeSessionId: resumeSessionId ? `s-${runId}` : null,
      project: { projectId: 'p1', root: projRoot },
      ...spec,
    }, createAcpRecorder().ctx).done;
    return { out, setCalls, promptCalled };
  }

  const s1 = await runPolicyScenario({ runId: 'h4-write', spec: { input: { purpose: 'implement', access: 'write', isolation: 'direct', prompt: 'edit' } } });
  assert.equal(s1.out.status, 'completed');
  assert.deepEqual(s1.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'workspace_session']]);
  assert.equal(s1.out.binding.observed.mode, 'workspace_session');
  assert.equal(s1.out.result.warnings.includes('config_drift'), false);

  const s2 = await runPolicyScenario({ runId: 'h4-read-static-write', spec: { executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' }, input: { purpose: 'review', access: 'read', isolation: 'direct', prompt: 'review' } } });
  assert.equal(s2.setCalls.length, 0);
  assert.equal(s2.out.binding.requested.mode, null);
  assert.equal(s2.out.binding.observed.mode, 'ask');
  assert.equal(s2.out.result.warnings.includes('config_drift'), false);

  const s3 = await runPolicyScenario({ runId: 'h4-resume-downgrade', resumeSessionId: true, initialPolicy: 'workspace_session', spec: { executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' }, input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'check' } } });
  assert.deepEqual(s3.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'ask']]);
  assert.equal(s3.out.binding.observed.mode, 'ask');
  assert.equal(s3.out.result.warnings.includes('config_drift'), false);

  const s4 = await runPolicyScenario({ runId: 'h4-explicit-ask', initialPolicy: 'workspace_session', spec: { mode: 'ask', input: { purpose: 'implement', access: 'write', isolation: 'direct', prompt: 'edit carefully' } } });
  assert.deepEqual(s4.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'ask']]);
  assert.equal(s4.out.binding.requested.mode, 'ask');
  assert.equal(s4.out.binding.observed.mode, 'ask');
  assert.equal(s4.out.result.warnings.includes('config_drift'), false);

  const s5 = await runPolicyScenario({ runId: 'h4-effort', spec: { executionProfile: { workerId: 'custom-hermes', effort: 'xhigh' }, input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'think' } } });
  assert.deepEqual(s5.setCalls.map((c) => [c.configId, c.value]), [['reasoning_effort', 'xhigh']]);
  assert.equal(s5.out.binding.observed.thoughtLevel, 'xhigh');
  assert.equal(s5.out.result.warnings.includes('config_drift'), false);

  const s6 = await runPolicyScenario({ runId: 'h4-downgrade-rpc-err', resumeSessionId: true, initialPolicy: 'workspace_session', downgradeBehavior: 'rpc_error', spec: { executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' }, input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'should block' } } });
  assert.equal(s6.out.status, 'blocked');
  assert.equal(s6.out.reason, 'readonly_policy_downgrade_failed');
  assert.equal(s6.promptCalled, false);
  assert.ok(String(s6.out.message || '').includes('policy locked'));

  const s7 = await runPolicyScenario({ runId: 'h4-downgrade-ignored', resumeSessionId: true, initialPolicy: 'workspace_session', downgradeBehavior: 'ignore', spec: { executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' }, input: { purpose: 'review', access: 'read', isolation: 'direct', prompt: 'should block' } } });
  assert.equal(s7.out.status, 'blocked');
  assert.equal(s7.out.reason, 'readonly_policy_downgrade_failed');
  assert.equal(s7.promptCalled, false);

  const s8 = await runPolicyScenario({ runId: 'h4-downgrade-no-ask', resumeSessionId: true, initialPolicy: 'workspace_session', policyOptionValues: ['workspace_session'], spec: { executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' }, input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'should block' } } });
  assert.equal(s8.out.status, 'blocked');
  assert.equal(s8.out.reason, 'readonly_policy_downgrade_failed');
  assert.equal(s8.promptCalled, false);
});
