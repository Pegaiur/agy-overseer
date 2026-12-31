// tests/unit/protocol/wave4a-workers-mode-config.test.ts — Wave 4A workers.json v2 受控 mode 与快照覆盖纯协议单测（零 Node I/O，兼容 test:portable）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIG_MODE_DECISIONS,
  ContractError,
  buildWorkerExecutionSnapshot,
  compileCasePlan,
  isConfigModeDecision,
  isValidWorkerMode,
  normalizeSingleDispatch,
  parseWorkersConfig,
  reconstructPlanFromV6Room,
  resolveWorkerSlot,
} from '@ovsr/protocol';

test('isValidWorkerMode 与 workers.json v2 槽位/预设 mode 校验（保默认 auto/null、拒 any/all/控制字符/空白/超长、v1 不扩张）', () => {
  for (const ok of ['auto', 'default', 'accept-edits', 'workspace_session', 'ask', 'custom:mode.v1', 'a']) {
    assert.equal(isValidWorkerMode(ok), true, `应接受合法 mode=${ok}`);
  }
  for (const bad of [
    '', ' ', ' auto', 'auto ', 'auto mode', 'any', 'ANY', 'all', 'All',
    'auto\n', 'auto\x00', 'a'.repeat(65), 123, true, null, {}, '-leading-dash',
  ]) {
    assert.equal(isValidWorkerMode(bad), false, `应拒绝非法 mode=${JSON.stringify(bad)}`);
  }

  // 省略 mode 时保持 agy-acp 默认 'auto'，codex-gpt / hermes-acp 默认 null
  const defaults = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    slots: {
      worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high' },
      'heavy-worker': { adapter: 'hermes-acp' },
      'gpt-expert': { adapter: 'codex-gpt' },
    },
    presets: [
      { id: 'custom-agy', adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh' },
      { id: 'custom-hermes', adapter: 'hermes-acp' },
      { id: 'custom-codex', adapter: 'codex-gpt' },
    ],
  });
  assert.equal(defaults.slots.worker.mode, 'auto');
  assert.equal(defaults.slots['heavy-worker'].mode, null);
  assert.equal(defaults.slots['gpt-expert'].mode, null);
  assert.equal(defaults.presets.find((p) => p.id === 'custom-agy')?.mode, 'auto');
  assert.equal(defaults.presets.find((p) => p.id === 'custom-hermes')?.mode, null);
  assert.equal(defaults.presets.find((p) => p.id === 'custom-codex')?.mode, null);

  // v2 槽位与预设显式配置合法 mode 与 null
  const configured = parseWorkersConfig({
    schemaVersion: 2,
    revision: 2,
    slots: {
      worker: { mode: 'accept-edits' },
      'heavy-worker': { mode: null },
      'agy-expert': { adapter: 'hermes-acp', mode: 'workspace_session' },
    },
    presets: [
      { id: 'custom-write', adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: 'custom-auto' },
      { id: 'custom-null', adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: null },
    ],
  });
  assert.deepEqual(configured.workerWarnings, []);
  assert.equal(configured.slots.worker.mode, 'accept-edits');
  assert.equal(configured.slots['heavy-worker'].mode, null);
  assert.equal(configured.slots['agy-expert'].mode, 'workspace_session');
  assert.equal(configured.presets.find((p) => p.id === 'custom-write')?.mode, 'custom-auto');
  assert.equal(configured.presets.find((p) => p.id === 'custom-null')?.mode, null);

  // v2 非法 mode 局部隔离内置槽、跳过非法 preset，不影响其他合法槽
  const invalidV2 = parseWorkersConfig({
    schemaVersion: 2,
    revision: 3,
    slots: {
      worker: { mode: 'any' },
      'heavy-worker': { mode: 'bad mode' },
      'agy-expert': { mode: 'x'.repeat(65) },
      'gpt-expert': { mode: 'ALL' },
    },
    presets: [
      { id: 'custom-bad-1', adapter: 'agy-acp', mode: 'all' },
      { id: 'custom-bad-2', adapter: 'agy-acp', mode: 'ok\nctrl' },
      { id: 'custom-good', adapter: 'agy-acp', mode: 'accept-edits' },
    ],
  });
  assert.equal(invalidV2.slots.worker.enabled, false);
  assert.equal(invalidV2.slots.worker.invalidReason, 'invalid_mode');
  assert.equal(invalidV2.slots['heavy-worker'].invalidReason, 'invalid_mode');
  assert.equal(invalidV2.slots['agy-expert'].invalidReason, 'invalid_mode');
  assert.equal(invalidV2.slots['gpt-expert'].invalidReason, 'invalid_mode');
  assert.throws(
    () => resolveWorkerSlot(invalidV2, 'worker'),
    (err: unknown) => err instanceof ContractError && err.reason === 'worker_config_invalid',
  );
  assert.deepEqual(invalidV2.presets.map((p) => p.id), ['custom-good']);
  assert.ok(invalidV2.workerWarnings.some((w) => w.includes('invalid_preset:custom-bad-1:invalid_preset_mode')));
  assert.ok(invalidV2.workerWarnings.some((w) => w.includes('invalid_preset:custom-bad-2:invalid_preset_mode')));

  // v1 schema 不扩张：携带 mode 必须报 v1_field_unsupported:mode
  const v1WithMode = parseWorkersConfig({
    schemaVersion: 1,
    revision: 1,
    slots: {
      worker: { model: 'gemini-helium', effort: 'high', mode: 'accept-edits' },
    },
    presets: [
      { id: 'custom-v1', adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: 'auto' },
    ],
  });
  assert.equal(v1WithMode.normalizedFromV1, true);
  assert.equal(v1WithMode.slots.worker.enabled, false);
  assert.equal(v1WithMode.slots.worker.invalidReason, 'v1_field_unsupported:mode');
  assert.equal(v1WithMode.presets.length, 0);
  assert.ok(v1WithMode.workerWarnings.some((w) => w.includes('v1_field_unsupported:mode')));
});

test('buildWorkerExecutionSnapshot 支持显式 mode 覆盖与省略沿用槽位 mode', () => {
  const cfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 7,
    slots: {
      worker: { mode: 'accept-edits' },
      'gpt-expert': { adapter: 'codex-gpt' },
    },
  });

  assert.equal(buildWorkerExecutionSnapshot(cfg.slots.worker, cfg.revision).mode, 'accept-edits');
  assert.equal(buildWorkerExecutionSnapshot(cfg.slots.worker, cfg.revision, { mode: 'auto' }).mode, 'auto');
  assert.equal(buildWorkerExecutionSnapshot(cfg.slots.worker, cfg.revision, { mode: null }).mode, null);
  assert.equal(buildWorkerExecutionSnapshot(cfg.slots['gpt-expert'], cfg.revision).mode, null);
  assert.equal(buildWorkerExecutionSnapshot(cfg.slots['gpt-expert'], cfg.revision, { mode: 'custom-mode' }).mode, 'custom-mode');
});

test('Wave 3 三态 mode：CONFIG_MODE_DECISIONS 含 host_default_preserved；compileCasePlan/normalizeSingleDispatch/reconstructPlanFromV6Room 区分省略/null/字符串并拒绝保留字与空白串', () => {
  assert.ok(CONFIG_MODE_DECISIONS.includes('host_default_preserved'));
  assert.equal(isConfigModeDecision('host_default_preserved'), true);

  const singleOmit = normalizeSingleDispatch({ brief: 'test', adapter: 'agy-acp' });
  const singleNull = normalizeSingleDispatch({ brief: 'test', adapter: 'agy-acp', mode: null });
  const singleAuto = normalizeSingleDispatch({ brief: 'test', adapter: 'agy-acp', mode: 'auto' });
  assert.equal(singleOmit.mode, undefined);
  assert.equal(singleNull.mode, null);
  assert.equal(singleAuto.mode, 'auto');
  assert.notEqual(singleOmit.canonicalIntent, singleNull.canonicalIntent);
  assert.notEqual(singleNull.canonicalIntent, singleAuto.canonicalIntent);
  assert.notEqual(singleOmit.canonicalIntent, singleAuto.canonicalIntent);
  for (const ok of ['accept-edits', null] as const) {
    assert.equal(normalizeSingleDispatch({ brief: 'test', adapter: 'agy-acp', mode: ok }).mode, ok);
    assert.equal(
      compileCasePlan({ template: 'consult', brief: 'ok', members: [{ id: 'm1', profile: 'agy-acp', mode: ok }] })
        .members[0]?.mode,
      ok,
    );
  }
  const invalidModes = [
    '', '   ', 'any', 'ALL', 'bad mode', 'ok\nctrl', ' auto', 'auto ', '-leading-dash', 'a'.repeat(65),
  ];
  for (const bad of invalidModes) {
    assert.throws(() => normalizeSingleDispatch({ brief: 'test', adapter: 'agy-acp', mode: bad }), ContractError);
  }

  const multiOmit = compileCasePlan({
    template: 'consult',
    brief: '三态意图',
    members: [{ id: 'm1', profile: 'agy-acp' }],
  });
  const multiNull = compileCasePlan({
    template: 'consult',
    brief: '三态意图',
    members: [{ id: 'm1', profile: 'agy-acp', mode: null }],
  });
  const multiAuto = compileCasePlan({
    template: 'consult',
    brief: '三态意图',
    members: [{ id: 'm1', profile: 'agy-acp', mode: 'auto' }],
  });
  assert.equal(multiOmit.members[0]?.mode, undefined);
  assert.equal(multiNull.members[0]?.mode, null);
  assert.equal(multiAuto.members[0]?.mode, 'auto');
  assert.notEqual(multiOmit.canonicalIntent, multiNull.canonicalIntent);
  assert.notEqual(multiNull.canonicalIntent, multiAuto.canonicalIntent);
  assert.notEqual(multiOmit.canonicalIntent, multiAuto.canonicalIntent);
  for (const bad of invalidModes) {
    assert.throws(
      () => compileCasePlan({ template: 'consult', brief: 'bad', members: [{ id: 'm1', profile: 'agy-acp', mode: bad }] }),
      ContractError,
    );
  }

  const recon = reconstructPlanFromV6Room({
    template: 'consult',
    brief: '还原三态',
    config: { v6: { version: 6, kind: 'room', policy: null, blind: false, nextInlineSlot: 3, rosterRevision: 1, removedMemberIds: [] } },
    members: [
      { id: 'm1', role: 'advisor', access: 'read', adapter: 'agy-acp', profile: 'worker', mode: null },
      { id: 'm2', role: 'advisor', access: 'read', adapter: 'agy-acp', profile: 'worker' },
    ],
  });
  assert.equal(recon.members[0]?.mode, null);
  assert.equal(recon.members[1]?.mode, undefined);
});
