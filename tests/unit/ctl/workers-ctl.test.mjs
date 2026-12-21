// tests/unit/ctl/workers-ctl.test.mjs — workers.json v1/v2 读写归一化、CLI 参数解析、变更构造与零提示词探针单元测试。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ALLOWED_WORKERS_TOP_LEVEL_KEYS,
  ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS,
  MAX_CUSTOM_PRESETS,
  WORKERS_FILENAME as SHARED_WORKERS_FILENAME,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  hasWorkersV2Feature,
  makeExecutionSnapshot,
  parseExecutionSnapshot,
  parseWorkersConfig,
  slotAllowsLabelAndPurposeHint,
  slotAllowsNullModelEffort,
} from '../../../src/shared/workers.mjs';
import {
  findConfigOption as neutralFindConfigOption,
  flattenOptionChoices as neutralFlattenOptionChoices,
} from '../../../src/platform/acp-options.mjs';
import {
  findConfigOption as agyFindConfigOption,
  flattenOptionChoices as agyFlattenOptionChoices,
} from '../../../src/platform/agy-exe.mjs';
import {
  WORKERS_FILENAME,
  buildWorkersAddMutation,
  buildWorkersPriorityMutation,
  buildWorkersProbeTargets,
  buildWorkersSetMutation,
  formatWorkersListPayload,
  parseWorkersMutationArgs,
  probeAcpWorkerConfig,
  probeGptWorkerConfig,
  probeHermesWorkerConfig,
  readExistingWorkersStrict,
  writeWorkersConfigAtomic,
} from '../../../src/ctl/workers.mjs';
import { withTempDir } from '../../support/env.mjs';

function makeAcpProbeChild({ pid, onMethod }) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
  const finish = (code = 0) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.emit('exit', code, null);
    child.emit('close', code, null);
  };
  child.kill = () => { finish(1); return true; };
  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      onMethod(JSON.parse(line), { send, finish, child });
    }
  });
  return { child, finish };
}

test('1. parseWorkersConfig 默认接受 v1 与 schemaVersion: 2（内存归一化 v1→v2，不改写用户文件）', (t) => {
  const dir = withTempDir(t, 'ovsr-workers-v4-');
  const filePath = path.join(dir, WORKERS_FILENAME);
  const v1Doc = {
    schemaVersion: 1,
    revision: 4,
    slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } },
    presets: [{ id: 'custom-opus', adapter: 'agy-acp', model: 'claude-opus-5-5', effort: 'xhigh' }],
  };
  const rawBefore = JSON.stringify(v1Doc, null, 2);
  fs.writeFileSync(filePath, rawBefore, 'utf8');

  const loaded = readExistingWorkersStrict(dir, filePath);
  assert.equal(loaded.exists, true);
  assert.equal(loaded.config.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(loaded.config.revision, 4);
  assert.equal(loaded.config.presets[0].memoryScope, null);
  assert.equal(loaded.config.presets[0].inlinePeer, false);
  // 原磁盘文件内容绝不被自动改写
  assert.equal(fs.readFileSync(filePath, 'utf8'), rawBefore);

  const payload = formatWorkersListPayload(loaded, { codexAvailable: true, hermesAvailable: false });
  assert.equal(payload.schemaVersion, 2);
  assert.equal(payload.hermesAvailable, false);
});

test('2. ctl/workers：新增 hermes-acp 预设、构建探测目标与缺失 CLI 诚实报不可用', async (t) => {
  const dir = withTempDir(t, 'ovsr-workers-v4-');
  const filePath = path.join(dir, WORKERS_FILENAME);
  const nextCfg = buildWorkersAddMutation(null, {
    id: 'custom-hermes',
    adapter: 'hermes-acp',
    label: 'Hermes 专家',
    memoryScope: 'case',
    inlinePeer: true,
  });
  assert.equal(nextCfg.schemaVersion, 2);
  assert.equal(nextCfg.presets[0].adapter, 'hermes-acp');
  assert.equal(nextCfg.presets[0].memoryScope, 'case');
  assert.equal(nextCfg.presets[0].inlinePeer, true);

  const written = await writeWorkersConfigAtomic(dir, filePath, nextCfg);
  assert.equal(written.registry.byId['custom-hermes'].adapter, 'hermes-acp');

  const targets = buildWorkersProbeTargets(written.registry.workers, { id: 'custom-hermes' });
  assert.deepEqual(targets, [{ id: 'custom-hermes', adapter: 'hermes-acp', model: null, effort: null }]);

  const missingRes = await probeHermesWorkerConfig({
    probeExe: async () => ({
      available: false,
      exe: null,
      reason: 'executable_not_found',
      warnings: ['hermes_not_installed'],
    }),
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.available, false);
  assert.equal(missingRes.reason, 'executable_not_found');
  assert.deepEqual(missingRes.warnings, ['hermes_not_installed']);

  const okRes = await probeHermesWorkerConfig({
    probeExe: async () => ({
      available: true,
      exe: 'C:\\tools\\hermes.exe',
      reason: null,
      warnings: [],
    }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.available, true);

  // 显式拒绝非法 schemaVersion 与旧 { allowV2: false } 拒 v2
  assert.throws(() => parseWorkersConfig({ schemaVersion: 3, revision: 1 }));
  assert.throws(() => parseWorkersConfig({ schemaVersion: 2, revision: 1 }, { allowV2: false }));
});

test('3. 回归 Batch B #3/#5：默认内置 ACP 槽位 inlinePeer=true、覆盖 false/恢复默认、CLI v2 参数解析与 v1 升 v2 隐性 Bug 修复', () => {
  const defReg = buildEffectiveWorkerRegistry(null);
  assert.equal(defReg.byId.worker.inlinePeer, true);
  assert.equal(defReg.byId['heavy-worker'].inlinePeer, true);
  assert.equal(defReg.byId['agy-expert'].inlinePeer, true);
  assert.equal(defReg.byId['gpt-expert'].inlinePeer, false);

  const overrideOffCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { inlinePeer: false } },
    presets: [{ id: 'custom-default-off', adapter: 'agy-acp' }],
  });
  const overrideOffReg = buildEffectiveWorkerRegistry(overrideOffCfg);
  assert.equal(overrideOffReg.byId.worker.inlinePeer, false, '显式 false 可关闭内置槽位 inlinePeer');
  assert.equal(overrideOffReg.byId['heavy-worker'].inlinePeer, true);
  assert.equal(overrideOffReg.byId['custom-default-off'].inlinePeer, false, 'custom-* 预设默认 inlinePeer=false');

  assert.deepEqual(
    parseWorkersMutationArgs(['set', 'worker', '--no-inline-peer', '--memory-scope=case']),
    {
      subcommand: 'set',
      targetId: 'worker',
      adapter: undefined,
      model: undefined,
      effort: undefined,
      label: undefined,
      purposeHint: undefined,
      enabled: undefined,
      memoryScope: 'case',
      inlinePeer: false,
      reload: false,
    },
  );
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--model', 'gemini-4-carbon']).model, 'gemini-4-carbon');
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--adapter', 'hermes-acp']).adapter, 'hermes-acp');
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-model']).model, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-effort']).effort, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-inline-peer']).inlinePeer, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-memory-scope']).memoryScope, null);
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--adapter', 'agy-acp', '--model', 'gemini-4-neon', '--effort', 'xhigh', '--label', 'AGY 复核']).adapter, 'agy-acp');
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--no-inline-peer']).inlinePeer, false);
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--memory-scope', 'run']).memoryScope, 'run');
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--inline-peer']).inlinePeer, true);
  assert.deepEqual(parseWorkersMutationArgs(['priority', 'hermes-acp,codex-gpt']), {
    subcommand: 'priority',
    driverPriority: ['hermes-acp', 'codex-gpt'],
    reload: false,
  });
  assert.deepEqual(parseWorkersMutationArgs(['priority', '--clear', '--reload']), {
    subcommand: 'priority',
    driverPriority: null,
    reload: true,
  });
  assert.equal(parseWorkersMutationArgs(['add', 'custom-min']).adapter, 'agy-acp');
  assert.equal(parseWorkersMutationArgs(['add', 'custom-h1', '--adapter=hermes-acp', '--memory-scope', 'project', '--inline-peer']).adapter, 'hermes-acp');
  assert.equal(parseWorkersMutationArgs(['add', 'custom-acp-off', '--no-inline-peer']).inlinePeer, false);

  for (const badArgs of [
    ['set', 'worker'],
    ['set', 'worker', '--adapter', 'bad-driver'],
    ['set', 'worker', '--inline-peer', '--no-inline-peer'],
    ['set', 'worker', '--inline-peer', '--clear-inline-peer'],
    ['set', 'worker', '--inline-peer', '--inline-peer'],
    ['set', 'worker', '--memory-scope', 'case', '--clear-memory-scope'],
    ['set', 'worker', '--memory-scope', 'case', '--memory-scope=run'],
    ['set', 'worker', '--memory-scope', 'global'],
    ['priority'],
    ['priority', '--clear', 'hermes-acp'],
    ['priority', 'hermes-acp,hermes-acp'],
    ['priority', 'hermes-acp,unknown'],
    ['priority', 'hermes-acp,'],
    ['add', 'custom-a', '--clear-model'],
    ['add', 'custom-a', '--clear-effort'],
    ['add', 'custom-a', '--clear-memory-scope'],
    ['add', 'custom-a', '--clear-inline-peer'],
    ['add', 'custom-a', '--adapter', 'agy-acp', '--adapter=hermes-acp'],
  ]) {
    assert.throws(
      () => parseWorkersMutationArgs(badArgs),
      (err) => err?.code === 'USAGE',
      `应抛 USAGE：${badArgs.join(' ')}`,
    );
  }

  for (const invalidSet of [
    { slot: 'worker', model: null },
    { slot: 'worker', effort: null },
    { slot: 'gpt-expert', label: 'x' },
    { slot: 'gpt-expert', purposeHint: 'implementation' },
    { slot: 'gpt-expert', adapter: 'agy-acp' },
  ]) {
    assert.throws(() => buildWorkersSetMutation(null, invalidSet), (err) => err?.code === 'USAGE');
  }

  const v1Base = { schemaVersion: 1, revision: 3, slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } }, presets: [] };
  const wToHermes = buildWorkersSetMutation(v1Base, { slot: 'worker', adapter: 'hermes-acp', model: 'deepseek-flash', effort: 'high' });
  assert.equal(wToHermes.slots.worker.adapter, 'hermes-acp');
  assert.equal(wToHermes.slots.worker.model, 'deepseek-flash');
  const wHermesCleared = buildWorkersSetMutation(wToHermes, { slot: 'worker', model: null, effort: null });
  assert.equal(Object.hasOwn(wHermesCleared.slots.worker, 'model'), false);
  assert.equal(Object.hasOwn(wHermesCleared.slots.worker, 'effort'), false);
  const wHermesToGpt = buildWorkersSetMutation(wToHermes, { slot: 'worker', adapter: 'codex-gpt' });
  assert.equal(wHermesToGpt.slots.worker.adapter, 'codex-gpt');
  assert.equal(Object.hasOwn(wHermesToGpt.slots.worker, 'model'), false, '切换驱动应丢弃未显式传入的旧 model');
  assert.equal(Object.hasOwn(wHermesToGpt.slots.worker, 'effort'), false, '切换驱动应丢弃未显式传入的旧 effort');
  assert.equal(buildEffectiveWorkerRegistry(wHermesToGpt).byId.worker.inlinePeer, false);
  const gptToAgy = buildWorkersSetMutation(null, { slot: 'gpt-expert', adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh', label: 'AGY 复核' });
  assert.equal(gptToAgy.slots['gpt-expert'].adapter, 'agy-acp');
  assert.equal(gptToAgy.slots['gpt-expert'].label, 'AGY 复核');

  // 回归 B2：带 label/purposeHint 的 gpt-expert 切回 codex-gpt（或 adapter: null）须自动清理遗留字段
  const gptToAgyFull = buildWorkersSetMutation(null, {
    slot: 'gpt-expert',
    adapter: 'agy-acp',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    label: 'AGY 复核专家',
    purposeHint: 'independent_review',
  });
  const gptBackToCodex = buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: 'codex-gpt' });
  assert.equal(gptBackToCodex.slots['gpt-expert'].adapter, 'codex-gpt');
  for (const key of ['label', 'purposeHint', 'model', 'effort']) {
    assert.equal(Object.hasOwn(gptBackToCodex.slots['gpt-expert'], key), false);
  }
  const gptBackByNull = buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: null });
  assert.equal(Object.hasOwn(gptBackByNull.slots, 'gpt-expert'), false, 'adapter: null 清空全部遗留字段后应移除空槽位');
  assert.throws(
    () => buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: 'codex-gpt', label: '违规' }),
    (err) => err?.code === 'USAGE',
  );

  const withPrio = buildWorkersPriorityMutation(gptToAgy, ['hermes-acp', 'codex-gpt']);
  assert.deepEqual(withPrio.driverPriority, ['hermes-acp', 'codex-gpt']);
  assert.equal(withPrio.slots['gpt-expert'].adapter, 'agy-acp', '更新 priority 不得丢失已有 slots');
  assert.equal(Object.hasOwn(buildWorkersPriorityMutation(withPrio, null), 'driverPriority'), false);

  const reboundReg = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 2,
      driverPriority: ['hermes-acp'],
      slots: {
        worker: { adapter: 'hermes-acp' },
        'heavy-worker': { adapter: 'codex-gpt' },
        'gpt-expert': { adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high' },
      },
    }),
  );
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'worker' }), [{ id: 'worker', adapter: 'hermes-acp', model: null, effort: null }]);
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'heavy-worker' }), [{ id: 'heavy-worker', adapter: 'codex-gpt', model: null, effort: null }]);
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'gpt-expert' }), [{ id: 'gpt-expert', adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high' }]);
  const listOut = formatWorkersListPayload({ exists: true, registry: reboundReg }, { hermesAvailable: false });
  assert.deepEqual(listOut.driverPriority, ['hermes-acp', 'agy-acp', 'codex-gpt']);
  assert.equal(listOut.workers[0].id, 'worker');

  const v1TurnOff = buildWorkersSetMutation(v1Base, { slot: 'worker', inlinePeer: false });
  assert.equal(v1TurnOff.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1TurnOff.slots.worker.inlinePeer, false);
  assert.equal(buildEffectiveWorkerRegistry(v1TurnOff).byId.worker.inlinePeer, false);
  const v1ClearInline = buildWorkersSetMutation(v1TurnOff, { slot: 'worker', inlinePeer: null });
  assert.equal(Object.hasOwn(v1ClearInline.slots.worker, 'inlinePeer'), false);
  assert.equal(buildEffectiveWorkerRegistry(v1ClearInline).byId.worker.inlinePeer, true, '删除键应恢复默认 true');

  const v1Mem = buildWorkersSetMutation(v1Base, { slot: 'worker', memoryScope: 'project' });
  assert.equal(v1Mem.slots.worker.memoryScope, 'project');
  assert.equal(Object.hasOwn(buildWorkersSetMutation(v1Mem, { slot: 'worker', memoryScope: null }).slots.worker, 'memoryScope'), false);

  const v1SingleModel = buildWorkersSetMutation(null, { slot: 'worker', model: 'gemini-4-carbon' });
  assert.equal(v1SingleModel.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1SingleModel.slots.worker.model, 'gemini-4-carbon');
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'gpt-expert', inlinePeer: true }),
    (err) => err?.code === 'USAGE' && err.message.includes('codex-gpt'),
  );
  const v1AddOff = buildWorkersAddMutation(v1Base, { id: 'custom-off', model: 'gemini-4-carbon', effort: 'high', inlinePeer: false });
  assert.equal(v1AddOff.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1AddOff.presets[0].inlinePeer, false);
});

test('4. 回归 H6-a：probeHermesWorkerConfig handshake:true 执行零提示词 ACP 握手、唯一后缀匹配与停稳清理', async (t) => {
  const cwd = withTempDir(t, 'ovsr-hermes-probe-cwd-');
  const methods = [];
  let seenEnv = null;
  let rmCalled = false;
  let currentModel = 'gemini:gemini-3.1-pro-preview';
  const makeOpts = () => [
    {
      id: 'model',
      currentValue: currentModel,
      options: [{ value: 'deepseek:deepseek-flash' }, { value: 'gemini:gemini-3.1-pro-preview' }],
    },
    { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'medium' }, { value: 'high' }] },
    { id: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
  ];

  const fakeSpawn = (_exe, args, opts) => {
    assert.ok(args.includes('acp'));
    seenEnv = opts.env;
    const { child, finish } = makeAcpProbeChild({
      pid: 43210,
      onMethod(msg, { send }) {
        methods.push(msg.method);
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') {
          assert.equal(msg.params.cwd, cwd);
          assert.deepEqual(msg.params.mcpServers, []);
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hp-1', configOptions: makeOpts() } });
        } else if (msg.method === 'session/set_config_option') {
          assert.equal(msg.params.value, 'deepseek:deepseek-flash');
          currentModel = msg.params.value;
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      },
    });
    child.stdin.on('end', () => finish(0));
    return child;
  };

  const res = await probeHermesWorkerConfig({
    handshake: true,
    model: 'deepseek-flash',
    cwd,
    env: {
      USERPROFILE: 'C:\\Users\\real',
      LOCALAPPDATA: 'C:\\Users\\real\\AppData\\Local',
      HERMES_HOME: 'C:\\Users\\real\\.hermes',
      ANTIGRAVITY_CSRF_TOKEN: 'secret',
    },
    probeExe: async () => ({ available: true, exe: 'C:\\tools\\hermes.exe', reason: null, warnings: [] }),
    spawnFn: fakeSpawn,
    rmSyncFn: () => { rmCalled = true; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.equal(res.cleanupOk, true);
  assert.equal(rmCalled, false, '不得误删用户 cwd');
  assert.equal(methods.includes('session/prompt'), false, '严禁发送 session/prompt');
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_config_option', 'session/close']);
  assert.equal(seenEnv.AGY_OVERSEER_WORKER_ROLE, 'hermes');
  assert.equal(seenEnv.HERMES_IGNORE_RULES, '1');
  assert.equal(seenEnv.HERMES_ACCEPT_HOOKS, '1');
  assert.equal(seenEnv.HERMES_HOME, 'C:\\Users\\real\\.hermes');
  assert.equal(seenEnv.LOCALAPPDATA, 'C:\\Users\\real\\AppData\\Local');
  assert.equal(seenEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.deepEqual(res.observed, { model: 'deepseek:deepseek-flash', effort: 'high', mode: 'ask' });
  assert.deepEqual(res.availableModels, ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview']);
  assert.equal(res.configOptions.length, 3);
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.mismatches, []);
  assert.equal(fs.existsSync(cwd), true);
});

test('5. 共享契约：中立 acp-options、三层单一真相源、快照表驱动边界与 add 校验上限', () => {
  assert.equal(neutralFindConfigOption, agyFindConfigOption);
  assert.equal(neutralFlattenOptionChoices, agyFlattenOptionChoices);
  assert.equal(WORKERS_FILENAME, SHARED_WORKERS_FILENAME);
  assert.equal(MAX_CUSTOM_PRESETS, 16);
  assert.deepEqual(ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS, ['schemaVersion', 'revision', 'slots', 'presets']);
  assert.deepEqual(ALLOWED_WORKERS_TOP_LEVEL_KEYS, ['schemaVersion', 'revision', 'driverPriority', 'slots', 'presets']);
  assert.equal(slotAllowsLabelAndPurposeHint('gpt-expert', 'codex-gpt'), false);
  assert.equal(slotAllowsLabelAndPurposeHint('gpt-expert', 'agy-acp'), true);
  assert.equal(slotAllowsNullModelEffort('agy-acp'), false);
  assert.equal(slotAllowsNullModelEffort('codex-gpt'), true);
  assert.equal(slotAllowsNullModelEffort('hermes-acp'), true);
  assert.equal(hasWorkersV2Feature({ slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } }, presets: [] }), false);
  assert.equal(hasWorkersV2Feature({ slots: { worker: { model: 'gemini-4-carbon' } }, presets: [] }), true);
  assert.equal(hasWorkersV2Feature({ slots: { 'gpt-expert': { model: 'gpt-5' } }, presets: [] }), false);
  assert.equal(hasWorkersV2Feature({ slots: { 'gpt-expert': { model: null, effort: null } }, presets: [] }), true);
  assert.equal(hasWorkersV2Feature({ slots: {}, presets: [{ id: 'custom-a', adapter: 'hermes-acp', model: 'm1', effort: 'high' }] }), true);
  assert.equal(hasWorkersV2Feature({ driverPriority: ['hermes-acp'], slots: {}, presets: [] }), true);
  assert.doesNotThrow(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { model: 'gpt-5' } } }, { allowV2: false }));
  assert.throws(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { model: null, effort: null } } }, { allowV2: false }));
  assert.doesNotThrow(() => parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { 'gpt-expert': { model: null, effort: null } } }, { allowV2: true }));

  assert.equal(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'gpt',
      label: 'GPT',
      registryRevision: 0,
      adapter: 'codex-gpt',
      role: 'gpt',
      model: 'gpt-5',
      thoughtLevel: null,
    }),
    null,
  );
  assert.ok(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'gpt',
      label: 'GPT',
      registryRevision: 0,
      adapter: 'codex-gpt',
      role: 'gpt',
      model: null,
      thoughtLevel: null,
    }),
  );
  assert.ok(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'helium-high',
      label: 'Helium High',
      registryRevision: 0,
      adapter: 'agy-acp',
      role: 'acp',
      model: 'gemini-helium',
      thoughtLevel: 'high',
    }),
  );
  assert.throws(() => makeExecutionSnapshot({ id: 'worker', label: 'W', adapter: 'agy-acp', model: null, effort: 'high' }));
  const hDefaultSnap = makeExecutionSnapshot({ id: 'custom-h-def', label: 'H', adapter: 'hermes-acp', model: null, effort: null });
  assert.equal(hDefaultSnap.memoryScope, 'case');
  assert.equal(hDefaultSnap.inlinePeer, false);

  assert.throws(() => buildWorkersAddMutation(null, { id: 123 }), (err) => err?.code === 'USAGE');
  const withDup = buildWorkersAddMutation(null, { id: 'custom-dup', model: 'gemini-4-carbon', effort: 'high' });
  assert.throws(
    () => buildWorkersAddMutation(withDup, { id: 'custom-DUP', model: 'gemini-4-carbon', effort: 'high' }),
    (err) => err?.code === 'USAGE',
  );
  let fullCfg = null;
  for (let i = 0; i < MAX_CUSTOM_PRESETS; i += 1) {
    fullCfg = buildWorkersAddMutation(fullCfg, { id: `custom-p${i}`, model: 'gemini-4-carbon', effort: 'high' });
  }
  assert.throws(
    () => buildWorkersAddMutation(fullCfg, { id: 'custom-overflow', model: 'gemini-4-carbon', effort: 'high' }),
    (err) => err?.code === 'USAGE',
  );
});

test('6. probeAcpWorkerConfig 共享骨架：差异披露、taskkill 失败诚实报 cleanupOk:false 与 128 语义', async () => {
  let cleanedDir = null;
  const agyDiffRes = await probeAcpWorkerConfig({
    model: 'gemini-4-carbon',
    effort: 'high',
    mode: 'auto',
    agyExe: 'C:\\tools\\agy.exe',
    rmSyncFn: (dir) => { cleanedDir = dir; fs.rmSync(dir, { recursive: true, force: true }); },
    spawnFn: () => {
      const { child, finish } = makeAcpProbeChild({
        pid: 54321,
        onMethod(msg, { send }) {
          const opts = [
            { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
            { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
            { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] },
          ];
          if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ap-1', configOptions: opts } });
          else if (msg.method === 'session/set_config_option') send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: opts } });
          else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        },
      });
      child.stdin.on('end', () => finish(0));
      return child;
    },
  });
  assert.equal(agyDiffRes.ok, true);
  assert.equal(agyDiffRes.cleanupOk, true);
  assert.ok(cleanedDir && !fs.existsSync(cleanedDir));
  assert.deepEqual(agyDiffRes.mismatches, [
    { id: 'model', requested: 'gemini-4-carbon', observed: 'gemini-helium', reason: 'value_unsupported' },
  ]);

  // 立即应答 session/close 但保持进程存活，以验证 exitWaitMs=30ms 后进入 taskkill 强停分支而不空等 1s RPC 超时
  let taskkillCalled = 0;
  const agyKillFailRes = await probeAcpWorkerConfig({
    model: 'gemini-4-carbon',
    effort: 'high',
    mode: 'auto',
    agyExe: 'C:\\tools\\agy.exe',
    platform: 'win32',
    exitWaitMs: 30,
    rmSyncFn: (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    taskkillFn: (pid) => {
      taskkillCalled += 1;
      assert.equal(pid, 54322);
      return { ok: false, status: 1 };
    },
    spawnFn: () => makeAcpProbeChild({
      pid: 54322,
      onMethod(msg, { send }) {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ap-2', configOptions: [] } });
        else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
      },
    }).child,
  });
  assert.equal(taskkillCalled, 1);
  assert.equal(agyKillFailRes.probeOk, true);
  assert.equal(agyKillFailRes.cleanupOk, false);
  assert.equal(agyKillFailRes.ok, false);

  // Windows 下 terminateProcessTree 返回 128/notFound（根先退但子孙未证实清理）也必须报 cleanupOk:false；exit 0 才报 true
  const runWinTerminateCase = async (tkErr, expectedCleanupOk) => {
    let execCalled = 0;
    let activeChild = null;
    const res = await probeAcpWorkerConfig({
      model: 'gemini-4-carbon',
      effort: 'high',
      mode: 'auto',
      agyExe: 'C:\\tools\\agy.exe',
      platform: 'win32',
      exitWaitMs: 30,
      rmSyncFn: (dir) => fs.rmSync(dir, { recursive: true, force: true }),
      execFileFn: (file, args, _opts, cb) => {
        execCalled += 1;
        assert.equal(file, 'taskkill.exe');
        assert.deepEqual(args, ['/PID', '54323', '/T', '/F']);
        // 模拟 taskkill 抵达期间根进程已退出
        activeChild.exitCode = 1;
        activeChild.emit('exit', 1, null);
        cb(tkErr);
      },
      spawnFn: () => {
        const { child } = makeAcpProbeChild({
          pid: 54323,
          onMethod(msg, { send }) {
            if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
            else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ap-3', configOptions: [] } });
            else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
          },
        });
        child.kill = () => true;
        activeChild = child;
        return child;
      },
    });
    assert.equal(execCalled, 1);
    assert.equal(res.probeOk, true);
    assert.equal(res.cleanupOk, expectedCleanupOk);
    assert.equal(res.ok, expectedCleanupOk);
  };
  await runWinTerminateCase(Object.assign(new Error('ERROR: The process was not found.'), { code: 128 }), false);
  await runWinTerminateCase(null, true);

  // probeGptWorkerConfig 经 ctl/workers 门面再导出仍可用
  const gptMissing = await probeGptWorkerConfig({ codexExe: null });
  assert.equal(gptMissing.ok, false);
  assert.equal(gptMissing.code, 'CODEX_UNAVAILABLE');
});
