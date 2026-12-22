// tests/unit/shared/contract-dispatch.test.mjs — 表驱动 dispatch 入参解析、profile/isolation 路由、路径/标题/预览纯规则与槽位改绑透传测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ERROR_CODES,
  canonicalJson,
  deriveTitleFromPrompt,
  extractTextPreview,
  normalizeRelPath,
  parseInput,
  resolveExecutionProfile,
  resolveRunIsolation,
  resolveStoredIsolation,
} from '../../../src/shared/contract.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('dispatch 入参瘦身、相对路径边界、标题派生与文本预览摘录', () => {
  const res = parseInput('dispatch', {
    requestId: 'req-1',
    projectId: 'dev',
    purpose: 'research',
    prompt: '## 请分析并发问题\n检查锁竞争与生命周期。',
    threadId: 'thread-abc12345',
  });
  assert.equal(res.title, '请分析并发问题');
  assert.equal(res.threadId, 'thread-abc12345');

  const impl = parseInput('dispatch', {
    requestId: 'req-2',
    projectId: 'agy-overseer',
    purpose: 'implement',
    prompt: '修复按钮对齐',
    scope: ['src\\ui\\board.mjs'],
    imagePaths: ['assets/before-1.png'],
  });
  assert.deepEqual(impl.scope, ['src/ui/board.mjs']);
  assert.deepEqual(impl.imagePaths, ['assets/before-1.png']);

  const reviewNoSource = parseInput('dispatch', {
    requestId: 'req-3',
    projectId: 'dev',
    purpose: 'review',
    prompt: '独立审查当前仓库',
  });
  assert.equal(reviewNoSource.purpose, 'review');
  assert.equal('sourceRunId' in reviewNoSource, false);
  assert.equal('profile' in reviewNoSource, false);

  throwsContractError(
    () => parseInput('dispatch', { requestId: 'req-4', projectId: 'dev', purpose: 'research', prompt: '测试', extraField: true }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => parseInput('dispatch', { requestId: 'salon.forged', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' }),
    ERROR_CODES.INVALID_INPUT,
  );

  // normalizeRelPath 合法与非法矩阵
  assert.equal(normalizeRelPath('src\\adapters\\codex-gpt.mjs'), 'src/adapters/codex-gpt.mjs');
  assert.equal(normalizeRelPath('src/sub/'), 'src/sub');
  for (const bad of [
    'C:/Windows/win.ini',
    '/etc/passwd',
    '../secret',
    'a/../b',
    'foo:stream',
    'CON.txt',
    'a/nul/b',
    'src\u00a0/',
    'src/sub\u2003/',
    'src /',
  ]) {
    throwsContractError(() => normalizeRelPath(bad), ERROR_CODES.INVALID_INPUT, undefined, JSON.stringify(bad));
  }

  // extractTextPreview 与 deriveTitleFromPrompt（含第 80 字符空白截断幂等）
  const preview = extractTextPreview(
    ['# 终审报告', '', '```js', 'const ignored = 1;', '```', '', '发现 2 处严重并发阻塞问题。', '', '第二段展开。'].join('\n'),
    180,
  );
  assert.ok(preview.includes('终审报告'));
  assert.ok(!preview.includes('const ignored'));
  assert.equal(deriveTitleFromPrompt('> 第一行任务说明\n第二行'), '第一行任务说明');
  const derived = deriveTitleFromPrompt(`${'a'.repeat(79)} tail`, 80);
  assert.equal(derived, 'a'.repeat(79));
  assert.equal(derived.trim(), derived);
  assert.equal(deriveTitleFromPrompt('###   \n\n  '), '未命名任务');
});

test('resolveExecutionProfile 现行 4 档、5 代历史只读（allowLegacy）与非法组合矩阵', () => {
  const profiles = {
    gptExpert: { adapter: 'codex-gpt', profile: 'gpt-expert', workerId: 'gpt-expert', label: 'GPT 专家', role: 'gpt', access: 'workspace-write', model: null, thoughtLevel: null, mode: null },
    worker: { adapter: 'agy-acp', profile: 'worker', workerId: 'worker', label: '主力 Worker', role: 'acp', access: 'workspace-write', model: 'gemini-helium', thoughtLevel: 'high', mode: 'auto' },
    heavyWorker: { adapter: 'agy-acp', profile: 'heavy-worker', workerId: 'heavy-worker', label: '重度 Worker', role: 'acp', access: 'workspace-write', model: 'gemini-helium', thoughtLevel: 'xhigh', mode: 'auto' },
    agyExpert: { adapter: 'agy-acp', profile: 'agy-expert', workerId: 'agy-expert', label: 'AGY 专家', role: 'acp', access: 'workspace-write', model: 'gemini-4-neon', thoughtLevel: 'xhigh', mode: 'auto' },
    legacyGpt: { adapter: 'codex-gpt', profile: 'gpt', workerId: 'gpt', label: 'GPT', role: 'gpt', access: 'workspace-write', model: null, thoughtLevel: null, mode: null },
    legacyHeliumHigh: { adapter: 'agy-acp', profile: 'helium-high', workerId: 'helium-high', label: 'Helium High', role: 'acp', access: 'workspace-write', model: 'gemini-helium', thoughtLevel: 'high', mode: 'auto' },
    legacyNeon: { adapter: 'agy-acp', profile: 'neon-xhigh', workerId: 'neon-xhigh', label: 'Neon XHigh', role: 'acp', access: 'workspace-write', model: 'gemini-4-neon', thoughtLevel: 'xhigh', mode: 'auto' },
    legacyHeliumMedium: { adapter: 'agy-acp', profile: 'helium-medium', workerId: 'helium-medium', label: 'Helium Medium', role: 'acp', access: 'workspace-write', model: 'gemini-helium', thoughtLevel: 'medium', mode: 'auto' },
    legacyHydrogen: { adapter: 'agy-acp', profile: 'hydrogen-high', workerId: 'hydrogen-high', label: 'Hydrogen High', role: 'acp', access: 'workspace-write', model: 'gemini-4-hydrogen', thoughtLevel: 'high', mode: 'auto' },
  };

  const validActive = [
    [{ purpose: 'research' }, profiles.gptExpert],
    [{ purpose: 'research', profile: 'gpt-expert' }, profiles.gptExpert],
    [{ profile: 'gpt-expert' }, profiles.gptExpert],
    [{ purpose: 'review' }, profiles.gptExpert],
    [{ purpose: 'review', profile: 'gpt-expert' }, profiles.gptExpert],
    [{ purpose: 'research', profile: 'worker' }, profiles.worker],
    [{ profile: 'worker' }, profiles.worker],
    [{ purpose: 'implement' }, profiles.worker],
    [{ purpose: 'implement', profile: 'worker' }, profiles.worker],
    [{ purpose: 'research', profile: 'heavy-worker' }, profiles.heavyWorker],
    [{ profile: 'heavy-worker' }, profiles.heavyWorker],
    [{ purpose: 'implement', profile: 'heavy-worker' }, profiles.heavyWorker],
    [{ purpose: 'research', profile: 'agy-expert' }, profiles.agyExpert],
    [{ profile: 'agy-expert' }, profiles.agyExpert],
    [{ purpose: 'implement', profile: 'agy-expert' }, profiles.agyExpert],
  ];
  for (const [input, expected] of validActive) {
    assert.deepEqual(resolveExecutionProfile(input), expected, JSON.stringify(input));
  }

  for (const bad of [
    {},
    { profile: 'gpt' },
    { purpose: 'research', profile: 'gpt' },
    { purpose: 'review', profile: 'gpt' },
    { profile: 'helium-high' },
    { purpose: 'implement', profile: 'helium-high' },
    { profile: 'neon-xhigh' },
    { purpose: 'research', profile: 'neon-xhigh' },
    { profile: 'helium-medium' },
    { purpose: 'research', profile: 'helium-medium' },
    { purpose: 'implement', profile: 'helium-medium' },
    { purpose: 'review', profile: 'helium-medium' },
    { profile: 'hydrogen-high' },
    { purpose: 'research', profile: 'hydrogen-high' },
    { purpose: 'implement', profile: 'hydrogen-high' },
    { purpose: 'review', profile: 'hydrogen-high' },
    { purpose: 'review', profile: 'worker' },
    { purpose: 'review', profile: 'heavy-worker' },
    { purpose: 'review', profile: 'agy-expert' },
    { purpose: 'implement', profile: 'gpt-expert' },
    { purpose: 'unknown' },
    { profile: 'unknown' },
  ]) {
    throwsContractError(() => resolveExecutionProfile(bad), ERROR_CODES.INVALID_INPUT, undefined, JSON.stringify(bad));
  }

  const validLegacy = [
    [{ profile: 'gpt' }, profiles.legacyGpt],
    [{ purpose: 'research' }, profiles.legacyGpt],
    [{ profile: 'helium-high' }, profiles.legacyHeliumHigh],
    [{ profile: 'neon-xhigh' }, profiles.legacyNeon],
    [{ profile: 'helium-medium' }, profiles.legacyHeliumMedium],
    [{ purpose: 'research', profile: 'helium-medium' }, profiles.legacyHeliumMedium],
    [{ purpose: 'implement', profile: 'helium-medium' }, profiles.legacyHeliumMedium],
    [{ profile: 'hydrogen-high' }, profiles.legacyHydrogen],
    [{ purpose: 'research', profile: 'hydrogen-high' }, profiles.legacyHydrogen],
    [{ purpose: 'implement', profile: 'hydrogen-high' }, profiles.legacyHydrogen],
    [{ purpose: 'implement' }, profiles.legacyHydrogen],
  ];
  for (const [input, expected] of validLegacy) {
    assert.deepEqual(resolveExecutionProfile(input, { allowLegacy: true }), expected, JSON.stringify(input));
  }
  for (const badLegacy of [
    { purpose: 'review', profile: 'helium-medium' },
    { purpose: 'review', profile: 'hydrogen-high' },
  ]) {
    throwsContractError(() => resolveExecutionProfile(badLegacy, { allowLegacy: true }), ERROR_CODES.INVALID_INPUT);
  }
});

test('resolveStoredIsolation 与 resolveRunIsolation 边界与保守回落矩阵', () => {
  const storedCases = [
    [{ purpose: 'research' }, null],
    [{ profile: 'gpt' }, null],
    [{ profile: 'gpt-expert' }, null],
    [{ purpose: 'review', profile: 'gpt' }, null],
    [{ purpose: 'review', profile: 'gpt-expert' }, null],
    [{ purpose: 'implement' }, 'worktree'],
    [{ purpose: 'implement', profile: 'worker' }, 'worktree'],
    [{ purpose: 'implement', profile: 'heavy-worker' }, 'worktree'],
    [{ purpose: 'implement', profile: 'agy-expert' }, 'worktree'],
    [{ purpose: 'implement', profile: 'helium-high' }, 'worktree'],
    [{ purpose: 'implement', profile: 'helium-medium' }, 'worktree'],
    [{ purpose: 'implement', profile: 'neon-xhigh' }, 'worktree'],
    [{ purpose: 'implement', profile: 'hydrogen-high' }, 'worktree'],
    [{ purpose: 'research', profile: 'worker' }, 'direct'],
    [{ purpose: 'research', profile: 'helium-high' }, 'direct'],
    [{ purpose: 'research', profile: 'helium-medium' }, 'direct'],
    [{ purpose: 'research', profile: 'neon-xhigh' }, 'direct'],
    [{ purpose: 'research', profile: 'hydrogen-high' }, 'direct'],
    [{ purpose: 'implement', isolation: 'direct' }, 'direct'],
    [{ purpose: 'implement', isolation: 'worktree' }, 'worktree'],
    [{ purpose: 'implement', profile: 'hydrogen-high', isolation: 'direct' }, 'direct'],
    [{ purpose: 'implement', profile: 'hydrogen-high', isolation: 'worktree' }, 'worktree'],
    [{ purpose: 'implement', profile: 'helium-medium', isolation: 'direct' }, 'direct'],
    [{ purpose: 'implement', profile: 'helium-medium', isolation: 'worktree' }, 'worktree'],
    [{ purpose: 'research', profile: 'agy-expert', isolation: 'worktree' }, 'worktree'],
    [{ profile: 'worker', isolation: 'direct' }, 'direct'],
    [{ profile: 'helium-high', isolation: 'direct' }, 'direct'],
    [{ profile: 'helium-medium', isolation: 'direct' }, 'direct'],
    [{ profile: 'hydrogen-high', isolation: 'direct' }, 'direct'],
  ];
  for (const [input, expected] of storedCases) {
    assert.equal(resolveStoredIsolation(input), expected, JSON.stringify(input));
  }
  for (const badIso of [null, '', 'sandbox', 'DIRECT', 123]) {
    throwsContractError(() => resolveStoredIsolation({ purpose: 'implement', isolation: badIso }), ERROR_CODES.INVALID_INPUT);
  }

  const runCases = [
    [{ adapter: 'codex-gpt' }, null],
    [{ adapter: 'codex-gpt', isolation: 'direct' }, null],
    [{ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'direct' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'implement', profile: 'helium-medium', isolation: 'direct' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'research', profile: 'helium-medium' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'implement', profile: 'hydrogen-high', isolation: 'direct' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'research', profile: 'hydrogen-high' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'implement' } }, 'worktree'],
    [{ adapter: 'agy-acp', input: { purpose: 'research', profile: 'neon-xhigh' } }, 'direct'],
    [{ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'worktree' }, isolation: 'direct' }, 'worktree'],
    [{ adapter: 'agy-acp', purpose: 'research', profile: 'neon-xhigh' }, 'direct'],
    [{ adapter: 'agy-acp', isolation: 'direct' }, 'direct'],
    [{ adapter: 'agy-acp', profile: 'neon-xhigh' }, 'worktree'],
    [{ adapter: 'agy-acp', profile: 'helium-high' }, 'worktree'],
    [{ adapter: 'agy-acp', profile: 'helium-medium' }, 'worktree'],
    [{ adapter: 'agy-acp', profile: 'hydrogen-high' }, 'worktree'],
    [{ adapter: 'agy-acp', input: { profile: 'neon-xhigh' } }, 'worktree'],
    [{ adapter: 'agy-acp' }, 'worktree'],
    [{ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'bogus' } }, 'worktree'],
    [null, 'worktree'],
  ];
  for (const [run, expected] of runCases) {
    assert.equal(resolveRunIsolation(run), expected, JSON.stringify(run));
  }
});

test('dispatch 条件折叠、ephemeral / sourceMode / imagePaths 表驱动校验与双次 parseInput 幂等', () => {
  const base = { requestId: 'req-p', projectId: 'dev', prompt: '分析问题' };

  // GPT 与 review 省略/显式 profile 行为及互斥差异
  const researchDefault = parseInput('dispatch', { ...base, purpose: 'research', threadId: 'thread-1', sourceRunId: 'run-src' });
  const researchExplicit = parseInput('dispatch', { ...base, purpose: 'research', profile: 'gpt-expert', threadId: 'thread-1', sourceRunId: 'run-src' });
  const gptMinimal = parseInput('dispatch', { ...base, profile: 'gpt-expert', threadId: 'thread-1', sourceRunId: 'run-src' });
  assert.equal('profile' in researchDefault, false);
  assert.equal(gptMinimal.purpose, 'research');
  assert.equal(gptMinimal.profile, 'gpt-expert');
  assert.deepEqual(gptMinimal, researchExplicit);
  assert.equal(canonicalJson(gptMinimal), canonicalJson(researchExplicit));

  const reviewDefault = parseInput('dispatch', { ...base, purpose: 'review', sourceRunId: 'run-src', threadId: 'thread-1' });
  const reviewExplicit = parseInput('dispatch', { ...base, purpose: 'review', profile: 'gpt-expert', sourceRunId: 'run-src', threadId: 'thread-1' });
  assert.equal('profile' in reviewDefault, false);
  assert.equal(reviewExplicit.profile, 'gpt-expert');
  assert.notEqual(canonicalJson(reviewDefault), canonicalJson(researchDefault));

  // ACP 极简派发显式保留 profile 且不补填 isolation/scope；implement 兼容入口与显式 worker 等价
  const workerMinimal = parseInput('dispatch', { ...base, profile: 'worker' });
  const implCompat = parseInput('dispatch', { ...base, purpose: 'implement' });
  assert.equal(workerMinimal.purpose, 'implement');
  assert.equal(workerMinimal.profile, 'worker');
  assert.equal('isolation' in workerMinimal, false);
  assert.equal('scope' in workerMinimal, false);
  assert.equal(canonicalJson(implCompat), canonicalJson(workerMinimal));

  const agyExpertMinimal = parseInput('dispatch', { ...base, profile: 'agy-expert' });
  assert.equal(agyExpertMinimal.purpose, 'implement');
  assert.equal(agyExpertMinimal.profile, 'agy-expert');
  assert.equal('isolation' in agyExpertMinimal, false);

  // 双次 parseInput 严格幂等并保留关键业务与路由字段（含第 80 字符空白截断、custom-fast review、ephemeral 与 sourceMode）
  const trickyPrompt = `${'x'.repeat(79)} trailing-word`;
  for (const raw of [
    { ...base, prompt: trickyPrompt, profile: 'gpt-expert' },
    { ...base, prompt: trickyPrompt, profile: 'worker' },
    { ...base, prompt: trickyPrompt, profile: 'heavy-worker' },
    { ...base, prompt: trickyPrompt, profile: 'agy-expert', isolation: 'direct' },
    { ...base, prompt: trickyPrompt, profile: 'custom-fast', isolation: 'direct' },
    { ...base, prompt: trickyPrompt, purpose: 'research', profile: 'worker', scope: ['src/a.mjs'], imagePaths: ['img-1.png'] },
    { ...base, prompt: trickyPrompt, purpose: 'research', profile: 'agy-expert', isolation: 'worktree', scope: ['src\\a.mjs'], imagePaths: ['img-1.png'], sourceRunId: 'run-src' },
    { ...base, prompt: trickyPrompt, purpose: 'implement', isolation: 'worktree', scope: ['src/sub/'] },
    { ...base, purpose: 'review', profile: 'custom-fast' },
    { requestId: 'eph-b1', projectId: 'dev', profile: 'gpt-expert', prompt: '烟测', ephemeral: true },
    { requestId: 'eph-b2a', projectId: 'dev', purpose: 'research', prompt: '烟测', ephemeral: true },
    { requestId: 'eph-b2b', projectId: 'dev', purpose: 'review', profile: 'gpt-expert', prompt: '烟测', ephemeral: true },
    { requestId: 'eph-f1', projectId: 'dev', profile: 'gpt-expert', prompt: '持久', ephemeral: false },
    { requestId: 'eph-f2', projectId: 'dev', purpose: 'research', prompt: '持久', ephemeral: false },
    { requestId: 'eph-f3', projectId: 'dev', profile: 'gpt-expert', prompt: '续聊', threadId: 'thr-1', ephemeral: false },
    { requestId: 'sm-1', projectId: 'dev', profile: 'gpt-expert', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-2', projectId: 'dev', purpose: 'review', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-3', projectId: 'dev', profile: 'worker', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-4', projectId: 'dev', purpose: 'implement', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
  ]) {
    const once = parseInput('dispatch', raw);
    if (raw.profile !== undefined) {
      assert.equal(once.profile, raw.profile, JSON.stringify(raw));
      if (raw.profile !== 'custom-fast') {
        assert.equal(resolveExecutionProfile(once).profile, raw.profile, JSON.stringify(raw));
      }
    }
    if (raw.purpose !== undefined) assert.equal(once.purpose, raw.purpose, JSON.stringify(raw));
    if (raw.isolation !== undefined) assert.equal(once.isolation, raw.isolation, JSON.stringify(raw));
    if (raw.ephemeral !== undefined) assert.equal(once.ephemeral, raw.ephemeral, JSON.stringify(raw));
    if (raw.sourceMode !== undefined) assert.equal(once.sourceMode, raw.sourceMode, JSON.stringify(raw));
    if (raw.sourceRunId !== undefined) assert.equal(once.sourceRunId, raw.sourceRunId, JSON.stringify(raw));
    const twice = parseInput('dispatch', once);
    assert.deepEqual(twice, once, JSON.stringify(raw));
    assert.equal(canonicalJson(twice), canonicalJson(once));
  }

  // ephemeral 三态保留（省略 / true / false 互不等价），省略 sourceMode 仍折叠
  const ephOmit = parseInput('dispatch', { ...base, profile: 'gpt-expert' });
  const ephFalse = parseInput('dispatch', { ...base, profile: 'gpt-expert', ephemeral: false });
  const ephTrue = parseInput('dispatch', { ...base, profile: 'gpt-expert', ephemeral: true });
  assert.equal('ephemeral' in ephOmit, false);
  assert.equal(ephFalse.ephemeral, false);
  assert.equal(ephTrue.ephemeral, true);
  assert.notEqual(canonicalJson(ephFalse), canonicalJson(ephOmit));
  assert.notEqual(canonicalJson(ephTrue), canonicalJson(ephFalse));
  assert.equal('sourceMode' in parseInput('dispatch', { ...base, profile: 'gpt-expert', sourceRunId: 'run-1' }), false);

  // imagePaths 绝对 / file:// / 相对路径归一化
  const okImages = parseInput('dispatch', {
    requestId: 'img-ok-1',
    profile: 'worker',
    prompt: '查看图片',
    imagePaths: ['C:\\outside\\a.png', 'file:///C:/outside/b.png', 'assets/sub/c.jpg', 'assets\\d.png'],
  });
  assert.deepEqual(okImages.imagePaths, ['C:\\outside\\a.png', 'C:\\outside\\b.png', 'assets/sub/c.jpg', 'assets/d.png']);
  assert.deepEqual(parseInput('dispatch', okImages), okImages);

  // 非法 dispatch 载荷统一矩阵（GPT / ACP / 退役档位 / ephemeral / sourceMode / imagePaths / 旧字段）
  const invalidPayloads = [
    { ...base },
    { ...base, profile: 'gpt-expert', isolation: 'direct' },
    { ...base, profile: 'gpt-expert', scope: ['src/a.mjs'] },
    { ...base, profile: 'gpt-expert', imagePaths: ['img-1.png'] },
    { ...base, purpose: 'research', isolation: 'worktree' },
    { ...base, purpose: 'research', scope: ['src/a.mjs'] },
    { ...base, purpose: 'research', imagePaths: ['img-1.png'] },
    { ...base, purpose: 'review', isolation: 'direct' },
    { ...base, purpose: 'review', scope: ['src/a.mjs'] },
    { ...base, purpose: 'review', imagePaths: ['img-1.png'] },
    { ...base, profile: 'gpt' },
    { ...base, profile: 'helium-high' },
    { ...base, profile: 'neon-xhigh' },
    { ...base, profile: 'helium-medium' },
    { ...base, purpose: 'implement', profile: 'helium-medium' },
    { ...base, purpose: 'research', profile: 'helium-medium' },
    { ...base, profile: 'hydrogen-high' },
    { ...base, purpose: 'implement', profile: 'hydrogen-high' },
    { ...base, purpose: 'research', profile: 'hydrogen-high' },
    { ...base, purpose: 'implement', scope: [] },
    { ...base, purpose: 'implement', isolation: 'invalid' },
    { ...base, purpose: 'implement', threadId: 'thread-1' },
    { ...base, profile: 'agy-expert', threadId: 'thread-1' },
    { ...base, purpose: 'research', profile: 'worker', threadId: 'thread-1' },
    { ...base, purpose: 'review', profile: 'worker' },
    { ...base, purpose: 'review', profile: 'heavy-worker' },
    { ...base, purpose: 'review', profile: 'agy-expert' },
    { ...base, purpose: 'implement', profile: 'gpt-expert' },
    { ...base, profile: 'gpt-expert', threadId: 'thr-1', ephemeral: true },
    { ...base, profile: 'worker', ephemeral: true },
    { ...base, profile: 'agy-expert', ephemeral: false },
    { ...base, purpose: 'implement', ephemeral: true },
    { ...base, profile: 'gpt-expert', sourceMode: 'changes' },
    { ...base, profile: 'gpt-expert', sourceRunId: 'run-1', sourceMode: 'default' },
    { ...base, profile: 'gpt-expert', sourceRunId: 'run-1', sourceMode: 'report' },
    { ...base, profile: 'worker', sourceRunId: 'run-1', sourceMode: true },
    { ...base, profile: 'worker', imagePaths: ['../escape.png'] },
    { ...base, profile: 'worker', imagePaths: ['assets/../../escape.png'] },
    { ...base, profile: 'worker', imagePaths: ['\\\\server\\share\\img.png'] },
    { ...base, profile: 'worker', imagePaths: ['C:\\img.png:ads'] },
    { ...base, profile: 'worker', imagePaths: ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'] },
    { ...base, profile: 'worker', imagePaths: [''] },
    { ...base, profile: 'worker', imageIds: ['img-1'] },
    { ...base, profile: 'worker', purpose: 'research', isolation: 'direct', sourceRunId: 'old-1', worktreeCheck: true },
  ];
  for (const bad of invalidPayloads) {
    throwsContractError(() => parseInput('dispatch', bad), ERROR_CODES.INVALID_INPUT, undefined, JSON.stringify(bad));
  }
});

test('内置槽位改绑注册表感知路由与 deferSlotAdapterValidation 透传（含 ephemeral: false 守卫）', () => {
  const reboundRegistry = {
    byId: {
      worker: { id: 'worker', label: 'Hermes 主力', adapter: 'hermes-acp', role: 'hermes', access: 'workspace-write', model: null, effort: null, mode: null },
      'heavy-worker': { id: 'heavy-worker', label: 'GPT 重度', adapter: 'codex-gpt', role: 'gpt', access: 'workspace-write', model: null, effort: null, mode: null },
      'gpt-expert': { id: 'gpt-expert', label: 'AGY 专家', adapter: 'agy-acp', role: 'acp', access: 'workspace-write', model: 'gemini-4-neon', effort: 'xhigh', mode: 'auto' },
    },
  };

  assert.equal(resolveExecutionProfile({ profile: 'worker', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'hermes-acp');
  assert.equal(resolveExecutionProfile({ profile: 'heavy-worker', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'codex-gpt');
  assert.equal(resolveExecutionProfile({ profile: 'gpt-expert', purpose: 'implement' }, { registry: reboundRegistry }).adapter, 'agy-acp');
  assert.equal(resolveExecutionProfile({ profile: 'gpt-expert', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'agy-acp');

  assert.equal(
    parseInput('dispatch', { requestId: 'rb-h-1', profile: 'worker', purpose: 'review', isolation: 'direct', scope: ['src/'], prompt: '复核' }, { registry: reboundRegistry }).purpose,
    'review',
  );
  assert.equal(
    parseInput('dispatch', { requestId: 'rb-g-1', profile: 'heavy-worker', threadId: 't-1', prompt: '续聊' }, { registry: reboundRegistry }).purpose,
    'research',
  );
  assert.equal(
    parseInput('dispatch', { requestId: 'rb-a-1', profile: 'gpt-expert', purpose: 'implement', isolation: 'direct', imagePaths: ['a.png'], prompt: '改图' }, { registry: reboundRegistry }).profile,
    'gpt-expert',
  );

  for (const bad of [
    { requestId: 'rb-h-img', profile: 'worker', imagePaths: ['a.png'], prompt: '看图' },
    { requestId: 'rb-h-thr', profile: 'worker', threadId: 't-1', prompt: '续聊' },
    { requestId: 'rb-g-impl', profile: 'heavy-worker', purpose: 'implement', prompt: '改代码' },
    { requestId: 'rb-g-iso', profile: 'heavy-worker', isolation: 'direct', prompt: '分析' },
    { requestId: 'rb-a-thr', profile: 'gpt-expert', threadId: 't-1', prompt: '续聊' },
  ]) {
    throwsContractError(() => parseInput('dispatch', bad, { registry: reboundRegistry }), ERROR_CODES.INVALID_INPUT);
  }

  // deferSlotAdapterValidation：不伪造 purpose/profile，仍拦非法字段与互斥，且保留 ephemeral: false 给实时注册表校验
  const deferred = parseInput('dispatch', { requestId: 'def-1', profile: 'worker', prompt: 'hi' }, { deferSlotAdapterValidation: true });
  assert.equal('purpose' in deferred, false);
  assert.equal(deferred.profile, 'worker');
  throwsContractError(
    () => parseInput('dispatch', { requestId: 'def-bad', profile: 'worker', threadId: 't-1', ephemeral: true, prompt: 'hi' }, { deferSlotAdapterValidation: true }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => parseInput('dispatch', { requestId: 'def-leg', profile: 'hydrogen-high', prompt: 'hi' }, { deferSlotAdapterValidation: true }),
    ERROR_CODES.INVALID_INPUT,
  );

  const defEphFalse = parseInput('dispatch', { requestId: 'def-eph-f', profile: 'worker', ephemeral: false, prompt: 'hi' }, { deferSlotAdapterValidation: true });
  assert.equal(defEphFalse.ephemeral, false);
  assert.equal('ephemeral' in defEphFalse, true);
  throwsContractError(() => parseInput('dispatch', defEphFalse, { registry: reboundRegistry }), ERROR_CODES.INVALID_INPUT, { reason: 'driver_param_unsupported' });
  throwsContractError(() => parseInput('dispatch', { ...defEphFalse, profile: 'gpt-expert' }, { registry: reboundRegistry }), ERROR_CODES.INVALID_INPUT, { reason: 'driver_param_unsupported' });
  throwsContractError(() => parseInput('dispatch', { ...defEphFalse, profile: 'worker', ephemeral: true }, { registry: reboundRegistry }), ERROR_CODES.INVALID_INPUT, { reason: 'driver_param_unsupported' });
  const codexKept = parseInput('dispatch', { ...defEphFalse, profile: 'heavy-worker' }, { registry: reboundRegistry });
  assert.equal(codexKept.ephemeral, false);
  assert.equal('ephemeral' in codexKept, true);
});
