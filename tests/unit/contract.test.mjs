// v2 共享契约单元测试：简化入参校验、相对路径边界、标题派生、诚实预览摘录与工具定义。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  BOARD_URI,
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  PROJECTIONS,
  TOOL_DEFS,
  canonicalJson,
  deriveTitleFromPrompt,
  extractTextPreview,
  normalizeRelPath,
  parseInput,
  parseResult,
  resolveExecutionProfile,
  resolveRunIsolation,
  resolveStoredIsolation,
} from '../../src/shared/contract.mjs';
import { SEMVER_RE, checkVersionSync } from '../../scripts/version.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('1. TOOL_DEFS 暴露 10 个工具（overseer_case 原位替代 overseer_salon）且不含 accept / handback / cancel / takeover', () => {
  const names = TOOL_DEFS.map((t) => t.name);
  assert.deepEqual(names, [
    'overseer_open_board',
    'overseer_dispatch',
    'overseer_case',
    'overseer_query',
    'overseer_stop',
    'overseer_board_list',
    'overseer_board_detail',
    'overseer_open_scene',
    'overseer_wait',
    'overseer_submit_wait',
  ]);
  const openBoard = TOOL_DEFS.find((t) => t.name === 'overseer_open_board');
  assert.equal(openBoard._meta.ui.resourceUri, BOARD_URI);
  assert.deepEqual(openBoard._meta.ui.visibility, ['model', 'app']);
  const caseTool = TOOL_DEFS.find((t) => t.name === 'overseer_case');
  assert.deepEqual(caseTool._meta.ui.visibility, ['model']);
});

test('2. dispatch 入参瘦身：research/review/implement 均以自然语言 prompt 为主，省略 title 自动派生', () => {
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

  assert.throws(
    () =>
      parseInput('dispatch', {
        requestId: 'req-4',
        projectId: 'dev',
        purpose: 'research',
        prompt: '测试',
        extraField: true,
      }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
});

test('3. normalizeRelPath 拒绝绝对路径、盘符、.. 上跳、ADS 冒号、保留设备名与去尾斜杠后的尾 Unicode 空白', () => {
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
    assert.throws(
      () => normalizeRelPath(bad),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法路径：${JSON.stringify(bad)}`,
    );
  }
});

test('4. extractTextPreview 跳过代码块/分隔线并诚实截取首段，deriveTitleFromPrompt 切片后去尾空白保证二次解析幂等', () => {
  const md = [
    '# 终审报告',
    '',
    '```js',
    'const ignored = 1;',
    '```',
    '',
    '发现 2 处严重并发阻塞问题：第一处发生在锁释放之前。',
    '',
    '第二段详细展开。',
  ].join('\n');
  const preview = extractTextPreview(md, 180);
  assert.ok(preview.includes('终审报告'));
  assert.ok(!preview.includes('const ignored'));
  assert.equal(deriveTitleFromPrompt('> 第一行任务说明\n第二行'), '第一行任务说明');

  // 第 80 个字符为空格时，deriveTitleFromPrompt 必须 trim 尾部空白，确保二次 parseInput 严格幂等
  const spaceAt80 = `${'a'.repeat(79)} tail`;
  const derived = deriveTitleFromPrompt(spaceAt80, 80);
  assert.equal(derived, 'a'.repeat(79));
  assert.equal(derived.trim(), derived);
  assert.equal(deriveTitleFromPrompt('###   \n\n  '), '未命名任务');
});

test('5. query / board_list / board_detail / stop / open_scene 与 parseResult 边界校验', () => {
  const qArt = parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'report' });
  assert.equal(qArt.offset, 0);
  assert.equal(qArt.limit, 4096);

  const bdDefault = parseInput('board_detail', { runId: 'run-1', artifactKind: 'report' });
  assert.equal(bdDefault.offset, 0);
  assert.equal(bdDefault.limit, 24 * 1024);

  const bd = parseInput('board_detail', { runId: 'run-1', artifactKind: 'diff', offset: 100, limit: 4096 });
  assert.equal(bd.artifactKind, 'diff');
  assert.equal(bd.offset, 100);
  assert.equal(bd.limit, 4096);

  assert.deepEqual(parseInput('stop', { requestId: 'req-stop-r1', runId: 'run-1' }), { requestId: 'req-stop-r1', runId: 'run-1' });
  assert.deepEqual(parseInput('open_scene', { runId: 'run-1' }), { runId: 'run-1' });
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));

  assert.deepEqual(parseResult('stop', { ok: true, data: { runId: 'run-1', status: 'stopping' } }), {
    ok: true,
    data: { runId: 'run-1', status: 'stopping' },
  });
  assert.throws(() => parseResult('stop', { ok: true }), ContractError);
});

test('6. resolveExecutionProfile 单一默认槽位、5 代历史只读及 resolveStoredIsolation/resolveRunIsolation 边界', () => {
  const expectedGpt = {
    adapter: 'codex-gpt',
    profile: 'gpt-expert',
    workerId: 'gpt-expert',
    label: 'GPT 专家',
    role: 'gpt',
    access: 'workspace-write',
    model: null,
    thoughtLevel: null,
    mode: null,
  };
  const expectedWorker = {
    adapter: 'agy-acp',
    profile: 'worker',
    workerId: 'worker',
    label: '主力 Worker',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'high',
    mode: 'auto',
  };
  const expectedHeavyWorker = {
    adapter: 'agy-acp',
    profile: 'heavy-worker',
    workerId: 'heavy-worker',
    label: '重度 Worker',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'xhigh',
    mode: 'auto',
  };
  const expectedAgyExpert = {
    adapter: 'agy-acp',
    profile: 'agy-expert',
    workerId: 'agy-expert',
    label: 'AGY 专家',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
    mode: 'auto',
  };
  const expectedLegacyGpt = {
    adapter: 'codex-gpt',
    profile: 'gpt',
    workerId: 'gpt',
    label: 'GPT',
    role: 'gpt',
    access: 'workspace-write',
    model: null,
    thoughtLevel: null,
    mode: null,
  };
  const expectedLegacyHeliumHigh = {
    adapter: 'agy-acp',
    profile: 'helium-high',
    workerId: 'helium-high',
    label: 'Helium High',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'high',
    mode: 'auto',
  };
  const expectedLegacyNeon = {
    adapter: 'agy-acp',
    profile: 'neon-xhigh',
    workerId: 'neon-xhigh',
    label: 'Neon XHigh',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
    mode: 'auto',
  };
  const expectedLegacyHeliumMedium = {
    adapter: 'agy-acp',
    profile: 'helium-medium',
    workerId: 'helium-medium',
    label: 'Helium Medium',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-helium',
    thoughtLevel: 'medium',
    mode: 'auto',
  };
  const expectedLegacyHydrogen = {
    adapter: 'agy-acp',
    profile: 'hydrogen-high',
    workerId: 'hydrogen-high',
    label: 'Hydrogen High',
    role: 'acp',
    access: 'workspace-write',
    model: 'gemini-4-hydrogen',
    thoughtLevel: 'high',
    mode: 'auto',
  };

  assert.deepEqual(resolveExecutionProfile({ purpose: 'research' }), expectedGpt);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'research', profile: 'gpt-expert' }), expectedGpt);
  assert.deepEqual(resolveExecutionProfile({ profile: 'gpt-expert' }), expectedGpt);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'research', profile: 'worker' }), expectedWorker);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'research', profile: 'heavy-worker' }), expectedHeavyWorker);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'research', profile: 'agy-expert' }), expectedAgyExpert);
  assert.deepEqual(resolveExecutionProfile({ profile: 'worker' }), expectedWorker);
  assert.deepEqual(resolveExecutionProfile({ profile: 'heavy-worker' }), expectedHeavyWorker);
  assert.deepEqual(resolveExecutionProfile({ profile: 'agy-expert' }), expectedAgyExpert);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'implement' }), expectedWorker);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'implement', profile: 'worker' }), expectedWorker);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'implement', profile: 'heavy-worker' }), expectedHeavyWorker);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'implement', profile: 'agy-expert' }), expectedAgyExpert);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'review' }), expectedGpt);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'review', profile: 'gpt-expert' }), expectedGpt);

  // 默认严格拒绝 5 代已退役档位（gpt / helium-high / neon-xhigh / helium-medium / hydrogen-high）及其他非法组合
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
    assert.throws(
      () => resolveExecutionProfile(bad),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法组合：${JSON.stringify(bad)}`,
    );
  }

  // 显式 allowLegacy: true 仅用于只读解析 5 代历史记录（允许 research / implement，ACP 仍拒绝 review）
  assert.deepEqual(resolveExecutionProfile({ profile: 'gpt' }, { allowLegacy: true }), expectedLegacyGpt);
  assert.deepEqual(resolveExecutionProfile({ purpose: 'research' }, { allowLegacy: true }), expectedLegacyGpt);
  assert.deepEqual(resolveExecutionProfile({ profile: 'helium-high' }, { allowLegacy: true }), expectedLegacyHeliumHigh);
  assert.deepEqual(resolveExecutionProfile({ profile: 'neon-xhigh' }, { allowLegacy: true }), expectedLegacyNeon);
  assert.deepEqual(resolveExecutionProfile({ profile: 'helium-medium' }, { allowLegacy: true }), expectedLegacyHeliumMedium);
  assert.deepEqual(
    resolveExecutionProfile({ purpose: 'research', profile: 'helium-medium' }, { allowLegacy: true }),
    expectedLegacyHeliumMedium,
  );
  assert.deepEqual(
    resolveExecutionProfile({ purpose: 'implement', profile: 'helium-medium' }, { allowLegacy: true }),
    expectedLegacyHeliumMedium,
  );
  assert.throws(
    () => resolveExecutionProfile({ purpose: 'review', profile: 'helium-medium' }, { allowLegacy: true }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    'allowLegacy: true 仍须拒绝 review + helium-medium',
  );
  assert.deepEqual(resolveExecutionProfile({ profile: 'hydrogen-high' }, { allowLegacy: true }), expectedLegacyHydrogen);
  assert.deepEqual(
    resolveExecutionProfile({ purpose: 'research', profile: 'hydrogen-high' }, { allowLegacy: true }),
    expectedLegacyHydrogen,
  );
  assert.deepEqual(
    resolveExecutionProfile({ purpose: 'implement', profile: 'hydrogen-high' }, { allowLegacy: true }),
    expectedLegacyHydrogen,
  );
  assert.deepEqual(resolveExecutionProfile({ purpose: 'implement' }, { allowLegacy: true }), expectedLegacyHydrogen);
  assert.throws(
    () => resolveExecutionProfile({ purpose: 'review', profile: 'hydrogen-high' }, { allowLegacy: true }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    'allowLegacy: true 仍须拒绝 review + hydrogen-high',
  );

  // resolveStoredIsolation：GPT 返回 null，ACP 非法 isolation 直接抛 INVALID_INPUT，兼容 5 代历史与新 4 档
  assert.equal(resolveStoredIsolation({ purpose: 'research' }), null);
  assert.equal(resolveStoredIsolation({ profile: 'gpt' }), null);
  assert.equal(resolveStoredIsolation({ profile: 'gpt-expert' }), null);
  assert.equal(resolveStoredIsolation({ purpose: 'review', profile: 'gpt' }), null);
  assert.equal(resolveStoredIsolation({ purpose: 'review', profile: 'gpt-expert' }), null);
  assert.equal(resolveStoredIsolation({ purpose: 'implement' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'worker' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'heavy-worker' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'agy-expert' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'helium-high' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'helium-medium' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'neon-xhigh' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'worker' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'helium-high' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'helium-medium' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'neon-xhigh' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'hydrogen-high' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'hydrogen-high' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'hydrogen-high', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'hydrogen-high', isolation: 'worktree' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'helium-medium', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', profile: 'helium-medium', isolation: 'worktree' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ purpose: 'implement', isolation: 'worktree' }), 'worktree');
  assert.equal(resolveStoredIsolation({ purpose: 'research', profile: 'agy-expert', isolation: 'worktree' }), 'worktree');
  assert.equal(resolveStoredIsolation({ profile: 'worker', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ profile: 'helium-high', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ profile: 'helium-medium', isolation: 'direct' }), 'direct');
  assert.equal(resolveStoredIsolation({ profile: 'hydrogen-high', isolation: 'direct' }), 'direct');

  for (const badIso of [null, '', 'sandbox', 'DIRECT', 123]) {
    assert.throws(
      () => resolveStoredIsolation({ purpose: 'implement', isolation: badIso }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `非法 isolation=${JSON.stringify(badIso)} 绝不可静默降级`,
    );
  }

  // resolveRunIsolation：GPT -> null；优先 run.input；顶层仅有 profile 缺 purpose/isolation 一律保守走 worktree
  assert.equal(resolveRunIsolation({ adapter: 'codex-gpt' }), null);
  assert.equal(resolveRunIsolation({ adapter: 'codex-gpt', isolation: 'direct' }), null);
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'direct' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement', profile: 'helium-medium', isolation: 'direct' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'research', profile: 'helium-medium' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement', profile: 'hydrogen-high', isolation: 'direct' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'research', profile: 'hydrogen-high' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement' } }),
    'worktree',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'research', profile: 'neon-xhigh' } }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'worktree' }, isolation: 'direct' }),
    'worktree',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', purpose: 'research', profile: 'neon-xhigh' }),
    'direct',
  );
  assert.equal(
    resolveRunIsolation({ adapter: 'agy-acp', isolation: 'direct' }),
    'direct',
  );
  // 关键反例：仅有 profile 缺 purpose/isolation 的顶层或 input 对象一律保守返回 worktree
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', profile: 'neon-xhigh' }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', profile: 'helium-high' }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', profile: 'helium-medium' }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', profile: 'hydrogen-high' }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', input: { profile: 'neon-xhigh' } }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp' }), 'worktree');
  assert.equal(resolveRunIsolation({ adapter: 'agy-acp', input: { purpose: 'implement', isolation: 'bogus' } }), 'worktree');
  assert.equal(resolveRunIsolation(null), 'worktree');
});

test('7. dispatch profile/isolation/scope 边界校验、条件折叠与双次 parseInput 幂等', () => {
  const base = { requestId: 'req-p', projectId: 'dev', prompt: '分析问题' };

  // GPT 极简入口与显式 research+gpt-expert 一致；省略 profile 的 research 保持省略以兼容历史重放，均双次幂等
  const researchDefault = parseInput('dispatch', { ...base, purpose: 'research', threadId: 'thread-1', sourceRunId: 'run-src' });
  const researchExplicitGpt = parseInput('dispatch', {
    ...base,
    purpose: 'research',
    profile: 'gpt-expert',
    threadId: 'thread-1',
    sourceRunId: 'run-src',
  });
  const gptMinimal = parseInput('dispatch', {
    ...base,
    profile: 'gpt-expert',
    threadId: 'thread-1',
    sourceRunId: 'run-src',
  });
  assert.equal('profile' in researchDefault, false);
  assert.deepEqual(parseInput('dispatch', researchDefault), researchDefault);
  assert.deepEqual(gptMinimal, researchExplicitGpt);
  assert.equal(gptMinimal.purpose, 'research');
  assert.equal(gptMinimal.profile, 'gpt-expert');
  assert.equal(canonicalJson(gptMinimal), canonicalJson(researchExplicitGpt));
  assert.deepEqual(parseInput('dispatch', gptMinimal), gptMinimal);

  // GPT 禁止 isolation / scope / imagePaths
  for (const badGpt of [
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
  ]) {
    assert.throws(
      () => parseInput('dispatch', badGpt),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 GPT 载荷：${JSON.stringify(badGpt)}`,
    );
  }

  // ACP 按 profile 极简派发（省略 purpose/isolation/scope）：一律显式持久化 profile，不自动补填 isolation 或 scope
  const workerMinimal = parseInput('dispatch', { ...base, profile: 'worker' });
  assert.equal(workerMinimal.purpose, 'implement');
  assert.equal(workerMinimal.profile, 'worker', 'ACP 新写必须显式保留 profile，防止与历史缺省 Hydrogen 行混淆');
  assert.equal('isolation' in workerMinimal, false, '严禁自动补填缺失的 isolation');
  assert.equal('scope' in workerMinimal, false, '严禁自动补填缺失的 scope');
  assert.deepEqual(parseInput('dispatch', workerMinimal), workerMinimal);

  // ACP 兼容入口（仅 purpose: 'implement'，无 profile）规范化后与显式 worker 完全一致且双次幂等
  const implCompat = parseInput('dispatch', { ...base, purpose: 'implement' });
  assert.equal(implCompat.purpose, 'implement');
  assert.equal(implCompat.profile, 'worker');
  assert.equal(canonicalJson(implCompat), canonicalJson(workerMinimal));
  assert.deepEqual(parseInput('dispatch', implCompat), implCompat);

  const agyExpertMinimal = parseInput('dispatch', { ...base, profile: 'agy-expert' });
  assert.equal(agyExpertMinimal.purpose, 'implement');
  assert.equal(agyExpertMinimal.profile, 'agy-expert');
  assert.equal('isolation' in agyExpertMinimal, false);
  assert.equal('scope' in agyExpertMinimal, false);
  assert.deepEqual(parseInput('dispatch', agyExpertMinimal), agyExpertMinimal);

  // research + worker：非默认 profile 必须保留，二次解析绝不漂移为 GPT！
  const researchWorker = parseInput('dispatch', {
    ...base,
    purpose: 'research',
    profile: 'worker',
    scope: ['src/a.mjs'],
    imagePaths: ['img-1.png'],
  });
  assert.equal(researchWorker.purpose, 'research');
  assert.equal(researchWorker.profile, 'worker');
  assert.equal('isolation' in researchWorker, false);
  assert.deepEqual(parseInput('dispatch', researchWorker), researchWorker);
  assert.equal(resolveExecutionProfile(parseInput('dispatch', researchWorker)).profile, 'worker');

  // research + agy-expert：允许 isolation/scope/imagePaths，禁止 threadId
  const researchAgyExpert = parseInput('dispatch', {
    ...base,
    purpose: 'research',
    profile: 'agy-expert',
    isolation: 'worktree',
    scope: ['src\\a.mjs'],
    imagePaths: ['img-1.png'],
    sourceRunId: 'run-src',
  });
  assert.equal(researchAgyExpert.profile, 'agy-expert');
  assert.equal(researchAgyExpert.isolation, 'worktree');
  assert.deepEqual(researchAgyExpert.scope, ['src/a.mjs']);
  assert.deepEqual(parseInput('dispatch', researchAgyExpert), researchAgyExpert);

  // 含第 80 字符为空格的 prompt 与所有 ACP/GPT 变体均满足双次 parseInput 严格幂等
  const trickyPrompt = `${'x'.repeat(79)} trailing-word`;
  for (const raw of [
    { ...base, prompt: trickyPrompt, profile: 'gpt-expert' },
    { ...base, prompt: trickyPrompt, profile: 'worker' },
    { ...base, prompt: trickyPrompt, profile: 'heavy-worker' },
    { ...base, prompt: trickyPrompt, profile: 'agy-expert', isolation: 'direct' },
    { ...base, prompt: trickyPrompt, profile: 'custom-fast', isolation: 'direct' },
    { ...base, prompt: trickyPrompt, purpose: 'research', profile: 'worker' },
    { ...base, prompt: trickyPrompt, purpose: 'implement', isolation: 'worktree', scope: ['src/sub/'] },
  ]) {
    const once = parseInput('dispatch', raw);
    const twice = parseInput('dispatch', once);
    assert.deepEqual(twice, once);
    assert.equal(canonicalJson(twice), canonicalJson(once));
  }

  // implement 允许省略 scope，但传入空数组 scope: []、5 代已退役旧名、非法 isolation 或 threadId 必须拒绝
  const implNoScope = parseInput('dispatch', { ...base, purpose: 'implement' });
  assert.equal('scope' in implNoScope, false);
  assert.equal('isolation' in implNoScope, false);
  assert.equal(implNoScope.profile, 'worker');
  assert.deepEqual(parseInput('dispatch', implNoScope), implNoScope);

  for (const badAcp of [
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
  ]) {
    assert.throws(
      () => parseInput('dispatch', badAcp),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 ACP 载荷：${JSON.stringify(badAcp)}`,
    );
  }

  // v4：custom-* 预设允许 purpose: 'review'（因为 custom-* 可指向 codex-gpt 或 hermes-acp）
  const customReview = parseInput('dispatch', { ...base, purpose: 'review', profile: 'custom-fast' });
  assert.equal(customReview.purpose, 'review');
  assert.equal(customReview.profile, 'custom-fast');

  // 新 Case 同样严格拒绝全部 5 代已退役档位，接受新 4 档与 custom-*
  const validWorkerCase = parseInput('case', {
    action: 'start',
    requestId: 'case-wrk-ok',
    template: 'salon',
    projectId: 'dev',
    brief: 'Worker Case 校验',
    members: [
      { id: 'heavy', alias: 'Heavy', profile: 'heavy-worker' },
      { id: 'gpt', alias: 'GPT', profile: 'gpt-expert' },
    ],
  });
  assert.equal(validWorkerCase.members[0].profile, 'heavy-worker');
  for (const retiredProfile of ['gpt', 'helium-high', 'neon-xhigh', 'helium-medium', 'hydrogen-high']) {
    assert.throws(
      () =>
        parseInput('case', {
          action: 'start',
          requestId: `case-${retiredProfile}-bad`,
          template: 'salon',
          projectId: 'dev',
          brief: '已退役档位应拒绝',
          members: [
            { id: 'a', alias: 'Alpha', profile: retiredProfile },
            { id: 'b', alias: 'Beta', profile: 'gpt-expert' },
          ],
        }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `新 Case 必须以 INVALID_INPUT 拒绝 ${retiredProfile}`,
    );
  }

  // review 保留 purpose='review' 原值；省略 profile 保持省略以兼容历史重放，显式 gpt-expert 保留 profile
  const reviewDefault = parseInput('dispatch', { ...base, purpose: 'review', sourceRunId: 'run-src', threadId: 'thread-1' });
  const reviewExplicitGpt = parseInput('dispatch', {
    ...base,
    purpose: 'review',
    profile: 'gpt-expert',
    sourceRunId: 'run-src',
    threadId: 'thread-1',
  });
  assert.equal(reviewDefault.purpose, 'review');
  assert.equal('profile' in reviewDefault, false);
  assert.equal(reviewExplicitGpt.purpose, 'review');
  assert.equal(reviewExplicitGpt.profile, 'gpt-expert');
  assert.deepEqual(parseInput('dispatch', reviewDefault), reviewDefault);
  assert.deepEqual(parseInput('dispatch', reviewExplicitGpt), reviewExplicitGpt);
  assert.notEqual(canonicalJson(reviewDefault), canonicalJson(researchDefault));
});

function matchesObjectSchema(branch, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const props = branch.properties || {};
  const required = branch.required || [];
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) return false;
  }
  if (branch.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!Object.hasOwn(props, key)) return false;
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    const prop = props[key];
    if (!prop) continue;
    if (Object.hasOwn(prop, 'const') && value !== prop.const) return false;
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) return false;
    if (prop.type === 'string') {
      if (typeof value !== 'string') return false;
      if (typeof prop.pattern === 'string' && !new RegExp(prop.pattern).test(value)) return false;
    }
    if (prop.type === 'array') {
      if (!Array.isArray(value)) return false;
      if (prop.minItems !== undefined && value.length < prop.minItems) return false;
      if (prop.maxItems !== undefined && value.length > prop.maxItems) return false;
    }
    if (prop.type === 'integer' && !Number.isSafeInteger(value)) return false;
    if (prop.type === 'boolean' && typeof value !== 'boolean') return false;
  }
  if (branch.if) {
    const sub = matchesObjectSchema(branch.if, obj) ? branch.then : branch.else;
    if (sub && !matchesObjectSchema(sub, obj)) return false;
  }
  return true;
}

test('8. query(projects/reconcile/status) 封闭入参、TOOL_DEFS 通过校验且 dispatch/query oneOf 严格互斥', () => {
  assert.deepEqual(parseInput('query', { view: 'status', runId: 'run-1' }), { view: 'status', runId: 'run-1' });
  assert.deepEqual(parseInput('query', { view: 'projects' }), { view: 'projects' });
  assert.deepEqual(parseInput('query', { view: 'reconcile', runId: 'run-1' }), { view: 'reconcile', runId: 'run-1' });
  assert.deepEqual(parseInput('query', { view: 'request', requestId: 'req-1' }), { view: 'request', requestId: 'req-1' });

  for (const badQuery of [
    { view: 'status', runId: 'run-1', extra: true },
    { view: 'projects', runId: 'run-1' },
    { view: 'reconcile' },
    { view: 'reconcile', runId: 'run-1', extra: true },
    { view: 'unknown_view' },
  ]) {
    assert.throws(
      () => parseInput('query', badQuery),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 query：${JSON.stringify(badQuery)}`,
    );
  }

  assert.doesNotThrow(() => ListToolsResultSchema.parse({ tools: TOOL_DEFS }));

  const dispatch = TOOL_DEFS.find((t) => t.name === 'overseer_dispatch');
  assert.ok(!dispatch.description.includes('只读调研/终审'));
  assert.ok(dispatch.description.includes('includeWorkers'));
  assert.ok(dispatch.description.includes('worktree'));
  assert.ok(dispatch.description.includes('BUSY'));
  assert.ok(dispatch.description.includes('projectPath'));
  const openScene = TOOL_DEFS.find((t) => t.name === 'overseer_open_scene');
  assert.ok(openScene.description.includes('direct') && openScene.description.includes('worktree'));

  const branches = dispatch.inputSchema.oneOf;
  assert.equal(branches.length, 4);

  // 分支 0：GPT 极简（无 purpose 键，profile 必填且 const: 'gpt-expert'）
  assert.equal(branches[0].properties.purpose, undefined);
  assert.equal(branches[0].properties.profile.const, 'gpt-expert');
  assert.deepEqual(branches[0].required, ['requestId', 'profile', 'prompt']);
  assert.ok(branches[0].properties.threadId && branches[0].properties.sourceRunId);
  assert.ok(branches[0].properties.isolation && branches[0].properties.scope && branches[0].properties.imagePaths, '显式 gpt-expert 分支须容纳改绑 agy-acp/hermes-acp 的参数并在运行期校验');

  // 分支 1：purpose 必填 research|review|implement（implement 时须显式带 profile='gpt-expert' 与分支 3 互斥）
  assert.deepEqual(branches[1].properties.purpose, { type: 'string', enum: ['research', 'review', 'implement'] });
  assert.equal(branches[1].properties.profile.const, 'gpt-expert');
  assert.deepEqual(branches[1].required, ['requestId', 'purpose', 'prompt']);
  assert.ok(branches[1].properties.threadId && branches[1].properties.sourceRunId);
  assert.ok(branches[1].properties.isolation && branches[1].properties.scope && branches[1].properties.imagePaths);

  // 分支 2：ACP/自定义预设统一（必填 profile 匹配选择器正则，可选 purpose/isolation/scope/imagePaths）
  assert.equal(typeof branches[2].properties.profile.pattern, 'string');
  assert.deepEqual(branches[2].properties.purpose.enum, ['research', 'implement', 'review']);
  assert.deepEqual(branches[2].properties.isolation.enum, ['direct', 'worktree']);
  assert.deepEqual(branches[2].required, ['requestId', 'profile', 'prompt']);
  assert.ok(branches[2].properties.threadId && branches[2].properties.ephemeral, '显式 profile 分支须容纳改绑 codex-gpt 的参数并在运行期校验');
  assert.ok(branches[2].properties.scope && branches[2].properties.imagePaths && branches[2].properties.sourceRunId);

  // 分支 3：ACP 兼容（必填 purpose: 'implement'，无 profile 键，可选 isolation/scope/imagePaths）
  assert.equal(branches[3].properties.purpose.const, 'implement');
  assert.equal(branches[3].properties.profile, undefined);
  assert.deepEqual(branches[3].properties.isolation.enum, ['direct', 'worktree']);
  assert.deepEqual(branches[3].required, ['requestId', 'purpose', 'prompt']);
  assert.ok(branches[3].properties.scope && branches[3].properties.imagePaths && branches[3].properties.sourceRunId);
  assert.equal(branches[3].properties.threadId, undefined);

  // 严格互斥验证：每条合法载荷（含改绑槽位可能需要的跨驱动组合）仅命中唯一分支，非法载荷命中 0 分支
  const validDispatchSamples = [
    [{ requestId: 'r1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' }, 0],
    [{ requestId: 'r2', projectPath: 'W:\\dev\\repo', profile: 'gpt-expert', prompt: 'hi', threadId: 't-1', sourceRunId: 'run-0' }, 0],
    [{ requestId: 'r2-rebind', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi', isolation: 'direct', imagePaths: ['a.png'] }, 0],
    [{ requestId: 'r3', projectId: 'dev', purpose: 'research', prompt: 'hi' }, 1],
    [{ requestId: 'r4', projectId: 'dev', purpose: 'research', profile: 'gpt-expert', prompt: 'hi' }, 1],
    [{ requestId: 'r5', projectId: 'dev', purpose: 'review', prompt: 'hi' }, 1],
    [{ requestId: 'r6', projectId: 'dev', purpose: 'review', profile: 'gpt-expert', prompt: 'hi', sourceRunId: 'run-0' }, 1],
    [{ requestId: 'r6-rebind', projectId: 'dev', purpose: 'implement', profile: 'gpt-expert', prompt: 'hi', isolation: 'worktree' }, 1],
    [{ requestId: 'r7', projectId: 'dev', profile: 'worker', prompt: 'hi' }, 2],
    [{ requestId: 'r7b', projectId: 'dev', profile: 'heavy-worker', prompt: 'hi' }, 2],
    [{ requestId: 'r8', projectId: 'dev', profile: 'agy-expert', prompt: 'hi', isolation: 'worktree' }, 2],
    [{ requestId: 'r8c', projectId: 'dev', profile: 'custom-fast', prompt: 'hi' }, 2],
    [{ requestId: 'r8-rebind-review', projectId: 'dev', purpose: 'review', profile: 'worker', prompt: 'hi', threadId: 't-1' }, 2],
    [{ requestId: 'r9', projectId: 'dev', purpose: 'research', profile: 'worker', prompt: 'hi', scope: ['src/a.mjs'] }, 2],
    [{ requestId: 'r10', projectId: 'dev', purpose: 'research', profile: 'agy-expert', prompt: 'hi', imagePaths: ['W:\\imgs\\1.png'] }, 2],
    [{ requestId: 'r11', projectId: 'dev', purpose: 'implement', profile: 'agy-expert', prompt: 'hi', isolation: 'direct' }, 2],
    [{ requestId: 'r12', projectId: 'dev', purpose: 'implement', prompt: 'hi' }, 3],
    [{ requestId: 'r13', projectId: 'dev', purpose: 'implement', prompt: 'hi', isolation: 'worktree', scope: ['src/a.mjs'] }, 3],
  ];
  for (const [sample, expectedIdx] of validDispatchSamples) {
    const hits = branches.map((b, i) => (matchesObjectSchema(b, sample) ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(hits, [expectedIdx], `载荷应唯一命中分支 ${expectedIdx}：${JSON.stringify(sample)}`);
  }

  const invalidDispatchSamples = [
    { requestId: 'b1', projectId: 'dev', prompt: 'hi' },
    { requestId: 'b3-legacy-gpt', projectId: 'dev', profile: 'gpt', prompt: 'hi' },
    { requestId: 'b3-legacy-high', projectId: 'dev', profile: 'helium-high', prompt: 'hi' },
    { requestId: 'b3-legacy-neon', projectId: 'dev', profile: 'neon-xhigh', prompt: 'hi' },
    { requestId: 'b3-legacy-med', projectId: 'dev', profile: 'helium-medium', prompt: 'hi' },
    { requestId: 'b3-legacy', projectId: 'dev', profile: 'hydrogen-high', prompt: 'hi' },
    { requestId: 'b8', projectId: 'dev', purpose: 'implement', prompt: 'hi', scope: [] },
    { requestId: 'b9', projectId: 'dev', profile: 'worker', prompt: 'hi', isolation: 'bad' },
    { requestId: 'b10', projectId: 'dev', purpose: 'implement', prompt: 'hi', threadId: 't-1' },
  ];
  for (const sample of invalidDispatchSamples) {
    const hits = branches.filter((b) => matchesObjectSchema(b, sample));
    assert.equal(hits.length, 0, `非法载荷不得命中任何分支：${JSON.stringify(sample)}`);
  }

  const caseTool = TOOL_DEFS.find((t) => t.name === 'overseer_case');
  const caseStartBranch = caseTool.inputSchema.oneOf.find((b) => b.properties.action?.const === 'start');
  assert.equal(typeof caseStartBranch.properties.members.items.properties.profile.pattern, 'string');
  assert.equal(caseStartBranch.properties.peerMode.default, undefined, 'peerMode 不得保留误导性静态 default: end_turn');
  assert.ok(caseStartBranch.properties.peerMode.description.includes('inline'));
  assert.ok(caseStartBranch.properties.peerMode.description.includes('single'));
  assert.equal(caseTool.inputSchema.oneOf.length, 5);

  const query = TOOL_DEFS.find((t) => t.name === 'overseer_query');
  assert.ok(query.description.includes('projects') && query.description.includes('reconcile'));
  const queryBranches = query.inputSchema.oneOf;
  assert.equal(queryBranches.length, 11);
  const statusBranch = queryBranches.find((b) => b.properties.view?.const === 'status');
  const projectsBranch = queryBranches.find((b) => b.properties.view?.const === 'projects');
  const reconcileBranch = queryBranches.find((b) => b.properties.view?.const === 'reconcile');
  const caseStatusBranch = queryBranches.find((b) => b.properties.view?.const === 'case_status');
  const caseDetailBranch = queryBranches.find((b) => b.properties.view?.const === 'case_detail');
  const caseListBranch = queryBranches.find((b) => b.properties.view?.const === 'case_list');
  const artifactPostBranch = queryBranches.find(
    (b) => b.properties.view?.const === 'artifact' && b.required.includes('postId'),
  );
  assert.ok(statusBranch && projectsBranch && reconcileBranch && caseStatusBranch && caseDetailBranch && caseListBranch && artifactPostBranch);
  assert.deepEqual(statusBranch.required, ['view', 'runId']);
  assert.equal(statusBranch.additionalProperties, false);
  assert.deepEqual(projectsBranch.required, ['view']);
  assert.equal(projectsBranch.additionalProperties, false);
  assert.equal(projectsBranch.properties.includeWorkers?.type, 'boolean');
  assert.deepEqual(reconcileBranch.required, ['view', 'runId']);
  assert.equal(reconcileBranch.additionalProperties, false);
  assert.deepEqual(caseStatusBranch.required, ['view', 'caseId']);
  assert.deepEqual(caseDetailBranch.required, ['view', 'caseId']);
  assert.deepEqual(caseListBranch.required, ['view']);

  for (const sample of [
    { view: 'projects' },
    { view: 'projects', includeWorkers: true },
    { view: 'reconcile', runId: 'run-1' },
    { view: 'status', runId: 'run-1' },
    { view: 'artifact', postId: 3, kind: 'report' },
    { view: 'case_status', caseId: 'case-1' },
    { view: 'case_detail', caseId: 'case-1', afterPostId: 2, limit: 20, projection: 'full' },
    { view: 'case_list', state: 'waiting', template: 'review_loop' },
  ]) {
    const hits = queryBranches.filter((b) => matchesObjectSchema(b, sample));
    assert.equal(hits.length, 1, `query 载荷应唯一命中 1 个分支：${JSON.stringify(sample)}`);
  }

  const stop = TOOL_DEFS.find((t) => t.name === 'overseer_stop');
  assert.ok(stop.description.includes('caseId') || stop.description.includes('委托'));
  assert.ok(stop.title.includes('委托'));
});

test('9. v2.6.0 投影默认值、双次解析幂等、看板字段隔离、切片边界、10 视图互斥与版本清单一致', () => {
  assert.match(OVERSEER_VERSION, SEMVER_RE);
  const versionCheck = checkVersionSync(REPO_ROOT);
  assert.equal(versionCheck.ok, true, versionCheck.errors.join('\n'));
  assert.equal(versionCheck.version, OVERSEER_VERSION);
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.version, OVERSEER_VERSION);
  assert.ok(manifest.description.startsWith(`v${OVERSEER_VERSION} `));
  assert.equal(manifest.description.includes('overseer-coordinator'), false);
  assert.equal(manifest.description.includes('overseer-aide'), false);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 0);
  for (const relParts of [
    ['plugin', 'rules', 'AGENTS.md'],
    ['plugin', 'skills', 'overseer', 'SKILL.md'],
  ]) {
    const absPath = path.join(REPO_ROOT, ...relParts);
    const stat = fs.lstatSync(absPath);
    assert.equal(stat.isFile(), true, `${relParts.join('/')} 须为普通文件`);
    assert.ok(fs.readFileSync(absPath, 'utf8').trim().length > 0, `${relParts.join('/')} 不得为空`);
  }
  for (const retiredDir of ['agents', 'subagents']) {
    assert.throws(
      () => fs.lstatSync(path.join(REPO_ROOT, 'plugin', retiredDir)),
      (err) => err?.code === 'ENOENT',
      `已退役目录 plugin/${retiredDir} 必须不存在（含空目录、文件或断链）`,
    );
  }
  assert.deepEqual([...PROJECTIONS], ['compact', 'full']);

  // query.list 条件默认 limit：compact=12，full=30，显式 limit 原样保留且双次解析严格幂等
  const listDefault = parseInput('query', { view: 'list' });
  assert.deepEqual(listDefault, { view: 'list', projection: 'compact', limit: 12 });
  assert.deepEqual(parseInput('query', listDefault), listDefault);

  const listExplicitCompact = parseInput('query', { view: 'list', projection: 'compact' });
  assert.deepEqual(listExplicitCompact, { view: 'list', projection: 'compact', limit: 12 });

  const listFull = parseInput('query', { view: 'list', projection: 'full' });
  assert.deepEqual(listFull, { view: 'list', projection: 'full', limit: 30 });
  assert.deepEqual(parseInput('query', listFull), listFull);

  const listCustomLimit = parseInput('query', { view: 'list', projection: 'compact', limit: 25, projectId: 'dev' });
  assert.deepEqual(listCustomLimit, { view: 'list', projection: 'compact', projectId: 'dev', limit: 25 });
  assert.deepEqual(parseInput('query', listCustomLimit), listCustomLimit);

  // query.detail 默认 projection="compact"，显式 "full" 保留且双次解析幂等
  const detailDefault = parseInput('query', { view: 'detail', runId: 'run-1' });
  assert.deepEqual(detailDefault, { view: 'detail', runId: 'run-1', projection: 'compact' });
  assert.deepEqual(parseInput('query', detailDefault), detailDefault);

  const detailFull = parseInput('query', { view: 'detail', runId: 'run-1', projection: 'full' });
  assert.deepEqual(detailFull, { view: 'detail', runId: 'run-1', projection: 'full' });
  assert.deepEqual(parseInput('query', detailFull), detailFull);

  // query.artifact 默认 4096 B，允许 2048/24576/65536，拒绝 3/65537 及负 offset
  assert.deepEqual(parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'report' }), {
    view: 'artifact',
    runId: 'run-1',
    kind: 'report',
    offset: 0,
    limit: 4096,
  });
  for (const goodLimit of [4, 2048, 24576, 65536]) {
    const parsed = parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'diff', limit: goodLimit });
    assert.equal(parsed.limit, goodLimit);
    assert.deepEqual(parseInput('query', parsed), parsed);
  }
  for (const badLimit of [3, 65537, 0, -1, 1.5, '4096']) {
    assert.throws(
      () => parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'report', limit: badLimit }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 query.artifact limit=${String(badLimit)}`,
    );
  }
  assert.throws(
    () => parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'report', offset: -1 }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 看板入口严格保持原默认值且拒绝 projection
  assert.deepEqual(parseInput('board_list', {}), { limit: 30 });
  assert.deepEqual(parseInput('board_detail', { runId: 'run-1', artifactKind: 'diff' }), {
    runId: 'run-1',
    artifactKind: 'diff',
    offset: 0,
    limit: 24576,
  });
  for (const [op, badPayload] of [
    ['board_list', { projection: 'compact' }],
    ['board_detail', { runId: 'run-1', projection: 'compact' }],
    ['open_board', { projection: 'compact' }],
    ['query', { view: 'list', projection: 'summary' }],
    ['query', { view: 'list', projection: null }],
    ['query', { view: 'detail', runId: 'run-1', projection: 'lite' }],
    ['query', { view: 'status', runId: 'run-1', projection: 'compact' }],
    ['query', { view: 'artifact', runId: 'run-1', kind: 'report', projection: 'compact' }],
    ['query', { view: 'request', requestId: 'req-1', projection: 'compact' }],
    ['query', { view: 'projects', projection: 'compact' }],
    ['query', { view: 'reconcile', runId: 'run-1', projection: 'compact' }],
  ]) {
    assert.throws(
      () => parseInput(op, badPayload),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `${op} 应拒绝非法载荷：${JSON.stringify(badPayload)}`,
    );
  }

  // TOOL_DEFS Schema 校验：list 去掉无条件 default:30 并在 description 写明条件默认，7 个分支严格互斥
  const queryTool = TOOL_DEFS.find((t) => t.name === 'overseer_query');
  const queryBranches = queryTool.inputSchema.oneOf;
  const listBranch = queryBranches.find((b) => b.properties.view?.const === 'list');
  const detailBranch = queryBranches.find((b) => b.properties.view?.const === 'detail');
  const artifactBranch = queryBranches.find((b) => b.properties.view?.const === 'artifact');
  assert.equal(listBranch.properties.limit.default, undefined, 'query.list limit 不得保留无条件 default');
  assert.ok(
    listBranch.properties.limit.description.includes('12') &&
      listBranch.properties.limit.description.includes('30'),
  );
  assert.deepEqual(listBranch.properties.projection.enum, ['compact', 'full']);
  assert.equal(listBranch.properties.projection.default, 'compact');
  assert.deepEqual(detailBranch.properties.projection.enum, ['compact', 'full']);
  assert.equal(detailBranch.properties.projection.default, 'compact');
  assert.equal(artifactBranch.properties.limit.default, 4096);

  const boardListTool = TOOL_DEFS.find((t) => t.name === 'overseer_board_list');
  const boardDetailTool = TOOL_DEFS.find((t) => t.name === 'overseer_board_detail');
  assert.equal(boardListTool.inputSchema.properties.projection, undefined);
  assert.equal(boardListTool.inputSchema.properties.limit.default, 30);
  assert.equal(boardDetailTool.inputSchema.oneOf.length, 2);
  const bdRunBranch = boardDetailTool.inputSchema.oneOf.find((b) => b.required.includes('runId'));
  const bdCaseBranch = boardDetailTool.inputSchema.oneOf.find((b) => b.required.includes('caseId'));
  assert.ok(bdRunBranch && bdCaseBranch);
  assert.equal(bdRunBranch.properties.projection, undefined);
  assert.equal(bdRunBranch.properties.limit.default, 24576);
  assert.equal(bdCaseBranch.properties.projection, undefined);

  // stop / open_scene / board_detail 均严格互斥 runId vs caseId（stop 额外要求 requestId）
  for (const op of ['stop', 'open_scene', 'board_detail']) {
    const base = op === 'stop' ? { requestId: 'req-mut-1' } : {};
    assert.deepEqual(parseInput(op, { ...base, caseId: 'case-1' }), { ...base, caseId: 'case-1' });
    assert.deepEqual(parseInput(op, { ...base, runId: 'run-1' }), { ...base, runId: 'run-1' });
    for (const bad of [base, { ...base, runId: 'run-1', caseId: 'case-1' }]) {
      assert.throws(
        () => parseInput(op, bad),
        (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `${op} 应拒绝同时缺少或同时包含 runId/caseId`,
      );
    }
  }

  // overseer_case 5 分支严格互斥、双次解析幂等且拒绝内部 salon. 前缀 requestId 与已退役 op='salon'
  const caseTool = TOOL_DEFS.find((t) => t.name === 'overseer_case');
  assert.equal(caseTool.inputSchema.oneOf.length, 5);
  assert.throws(
    () => parseInput('salon', { action: 'start' }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
  );
  const validCaseSamples = [
    {
      action: 'start',
      requestId: 'req-c-1',
      template: 'salon',
      projectId: 'dev',
      brief: '讨论架构',
      members: [
        { id: 'a', alias: 'Jamie', profile: 'agy-expert' },
        { id: 'b', alias: 'Codie', profile: 'gpt-expert' },
      ],
    },
    {
      action: 'pause',
      requestId: 'req-c-pause',
      caseId: 'case-1',
      expectedRevision: 1,
      reason: '人工复核',
    },
    {
      action: 'resume',
      requestId: 'req-c-2',
      caseId: 'case-1',
      expectedRevision: 2,
      message: '继续按方案 B 推演',
      next: 'continue',
    },
    {
      action: 'close',
      requestId: 'req-c-4',
      caseId: 'case-1',
      expectedRevision: 4,
      summary: '已采纳草案',
    },
    {
      action: 'release',
      requestId: 'req-c-5',
      caseId: 'case-1',
      expectedRevision: 5,
      runId: 'run-unknown-1',
      confirmedStopped: true,
    },
  ];
  for (const sample of validCaseSamples) {
    const hits = caseTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, sample));
    assert.equal(hits.length, 1, `case 载荷应唯一命中 1 个分支：${JSON.stringify(sample)}`);
    const once = parseInput('case', sample);
    const twice = parseInput('case', once);
    assert.deepEqual(twice, once);
  }
  assert.throws(
    () => parseInput('dispatch', { requestId: 'salon.forged', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => parseInput('case', { ...validCaseSamples[0], requestId: 'salon.forged' }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  for (const validSample of [
    { view: 'list' },
    { view: 'list', projection: 'compact', limit: 12 },
    { view: 'list', projection: 'full', limit: 30 },
    { view: 'detail', runId: 'r1' },
    { view: 'detail', runId: 'r1', projection: 'full' },
    { view: 'status', runId: 'r1' },
    { view: 'artifact', runId: 'r1', kind: 'report', offset: 0, limit: 4096 },
    { view: 'request', requestId: 'req-1' },
    { view: 'projects' },
    { view: 'reconcile', runId: 'r1' },
  ]) {
    const hits = queryBranches.filter((b) => matchesObjectSchema(b, validSample));
    assert.equal(hits.length, 1, `合法 query 样本应唯一命中 1 个分支：${JSON.stringify(validSample)}`);
  }

  for (const invalidSample of [
    { view: 'list', projection: 'bad' },
    { view: 'detail', runId: 'r1', projection: 'bad' },
    { view: 'status', runId: 'r1', projection: 'compact' },
    { view: 'artifact', runId: 'r1', kind: 'report', projection: 'compact' },
    { view: 'request', requestId: 'req-1', projection: 'compact' },
    { view: 'projects', projection: 'compact' },
    { view: 'reconcile', runId: 'r1', projection: 'compact' },
  ]) {
    const hits = queryBranches.filter((b) => matchesObjectSchema(b, invalidSample));
    assert.equal(hits.length, 0, `非法 query 样本不得命中任何分支：${JSON.stringify(invalidSample)}`);
  }
});

test('10. P1-2：query(list) 与 board_list 可选 threadId 过滤、双次解析幂等、salon_list 拒绝及 TOOL_DEFS 同步', () => {
  // 10a) 合法 threadId 保留且双次 parseInput 严格幂等；省略时不写入 threadId 键
  const listWithThread = parseInput('query', { view: 'list', threadId: 'thr-abc-12345678' });
  assert.deepEqual(listWithThread, {
    view: 'list',
    projection: 'compact',
    threadId: 'thr-abc-12345678',
    limit: 12,
  });
  assert.deepEqual(parseInput('query', listWithThread), listWithThread);
  assert.equal(canonicalJson(parseInput('query', listWithThread)), canonicalJson(listWithThread));

  const listWithoutThread = parseInput('query', { view: 'list' });
  assert.equal('threadId' in listWithoutThread, false);
  assert.deepEqual(parseInput('query', listWithoutThread), listWithoutThread);

  // 允许与 adapter: 'agy-acp' 组合（不额外抛错，由查询自然返回空集）
  const listAcpWithThread = parseInput('query', { view: 'list', adapter: 'agy-acp', threadId: 'thr-any-id' });
  assert.equal(listAcpWithThread.adapter, 'agy-acp');
  assert.equal(listAcpWithThread.threadId, 'thr-any-id');
  assert.deepEqual(parseInput('query', listAcpWithThread), listAcpWithThread);

  const boardWithThread = parseInput('board_list', { scope: 'all', threadId: 'thr-board-1' });
  assert.deepEqual(boardWithThread, { scope: 'all', threadId: 'thr-board-1', limit: 30 });
  assert.deepEqual(parseInput('board_list', boardWithThread), boardWithThread);

  const boardWithoutThread = parseInput('board_list', {});
  assert.equal('threadId' in boardWithoutThread, false);

  // 10b) 非法 threadId 一律拒绝 INVALID_INPUT
  for (const badId of ['', '   ', 'thr with space', 'thr\nid', 'a'.repeat(129), 123, null]) {
    assert.throws(
      () => parseInput('query', { view: 'list', threadId: badId }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `query(list) 应拒绝非法 threadId=${JSON.stringify(badId)}`,
    );
    assert.throws(
      () => parseInput('board_list', { threadId: badId }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `board_list 应拒绝非法 threadId=${JSON.stringify(badId)}`,
    );
  }

  // 10c) query(case_list) 必须拒绝 threadId；旧视图 salon_list/salon_detail/salon_status 已被拒
  assert.throws(
    () => parseInput('query', { view: 'case_list', threadId: 'thr-1' }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    'case_list 必须拒绝未授权字段 threadId',
  );
  for (const retiredView of ['salon_list', 'salon_detail', 'salon_status']) {
    assert.throws(
      () => parseInput('query', { view: retiredView }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  }

  // 10d) TOOL_DEFS 同步校验
  const queryTool = TOOL_DEFS.find((t) => t.name === 'overseer_query');
  const listBranch = queryTool.inputSchema.oneOf.find((b) => b.properties.view?.const === 'list');
  const caseListBranch = queryTool.inputSchema.oneOf.find((b) => b.properties.view?.const === 'case_list');
  const boardListTool = TOOL_DEFS.find((t) => t.name === 'overseer_board_list');

  assert.equal(listBranch.properties.threadId.type, 'string');
  assert.equal(listBranch.properties.threadId.minLength, 1);
  assert.equal(listBranch.properties.threadId.maxLength, 128);
  assert.equal(caseListBranch.properties.threadId, undefined);

  assert.equal(boardListTool.inputSchema.properties.threadId.type, 'string');
  assert.equal(boardListTool.inputSchema.properties.threadId.minLength, 1);
  assert.equal(boardListTool.inputSchema.properties.threadId.maxLength, 128);

  assert.equal(
    queryTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { view: 'list', threadId: 'thr-1' })).length,
    1,
  );
  assert.equal(
    queryTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { view: 'case_list', threadId: 'thr-1' })).length,
    0,
  );
});

test('11. v4：dispatch GPT ephemeral 与 case(close) 校验、artifact 支持 runId/postId 互斥与 TOOL_DEFS 同步', () => {
  // 11a) GPT 分支 1/2 支持 ephemeral: true，且双次 parseInput 幂等
  for (const raw of [
    { requestId: 'eph-b1', projectId: 'dev', profile: 'gpt-expert', prompt: '烟测', ephemeral: true },
    { requestId: 'eph-b2a', projectId: 'dev', purpose: 'research', prompt: '烟测', ephemeral: true },
    { requestId: 'eph-b2b', projectId: 'dev', purpose: 'review', profile: 'gpt-expert', prompt: '烟测', ephemeral: true },
  ]) {
    const once = parseInput('dispatch', raw);
    assert.equal(once.ephemeral, true);
    const twice = parseInput('dispatch', once);
    assert.deepEqual(twice, once);
    assert.equal(canonicalJson(twice), canonicalJson(once));
  }

  // 11b) ephemeral: false 折叠省略不写入 out
  const omitted = parseInput('dispatch', { requestId: 'eph-off-1', projectId: 'dev', profile: 'gpt-expert', prompt: '常规' });
  const explicitFalse = parseInput('dispatch', {
    requestId: 'eph-off-1',
    projectId: 'dev',
    profile: 'gpt-expert',
    prompt: '常规',
    ephemeral: false,
  });
  assert.equal('ephemeral' in omitted, false);
  assert.equal('ephemeral' in explicitFalse, false);
  assert.deepEqual(explicitFalse, omitted);

  // 11c) ephemeral: true 与 threadId 互斥；非布尔拒 INVALID_INPUT；ACP 拒 ephemeral
  assert.throws(
    () =>
      parseInput('dispatch', {
        requestId: 'eph-mutex',
        projectId: 'dev',
        profile: 'gpt-expert',
        threadId: 'thr-1',
        ephemeral: true,
        prompt: '冲突',
      }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  for (const acpRaw of [
    { requestId: 'eph-acp-1', projectId: 'dev', profile: 'worker', prompt: '实现', ephemeral: true },
    { requestId: 'eph-acp-2', projectId: 'dev', profile: 'agy-expert', prompt: '实现', ephemeral: false },
    { requestId: 'eph-acp-3', projectId: 'dev', purpose: 'implement', prompt: '实现', ephemeral: true },
  ]) {
    assert.throws(
      () => parseInput('dispatch', acpRaw),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  }

  // 11d) query.artifact 支持 runId 或 postId（严格互斥）
  assert.deepEqual(parseInput('query', { view: 'artifact', postId: 5, kind: 'report' }), {
    view: 'artifact',
    postId: 5,
    kind: 'report',
    offset: 0,
    limit: 4096,
  });
  for (const badArt of [
    { view: 'artifact', kind: 'report' },
    { view: 'artifact', runId: 'r1', postId: 5, kind: 'report' },
    { view: 'artifact', postId: 0, kind: 'report' },
  ]) {
    assert.throws(
      () => parseInput('query', badArt),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  }

  // 11e) case(close) 接受 acceptVersion / reviewId / summary
  const closeParsed = parseInput('case', {
    action: 'close',
    requestId: 'cls-v4-1',
    caseId: 'case-1',
    expectedRevision: 2,
    acceptVersion: 7,
    reviewId: 'run-rev-1',
    summary: '盲审通过',
  });
  assert.equal(closeParsed.acceptVersion, 7);
  assert.equal(closeParsed.reviewId, 'run-rev-1');

  const dispatchTool = TOOL_DEFS.find((t) => t.name === 'overseer_dispatch');
  const [gptBranch1, gptBranch2, acpBranch3, acpBranch4] = dispatchTool.inputSchema.oneOf;
  assert.equal(gptBranch1.properties.ephemeral?.type, 'boolean');
  assert.equal(gptBranch2.properties.ephemeral?.type, 'boolean');
  assert.equal(acpBranch3.properties.ephemeral?.type, 'boolean', '显式 profile 分支须容纳改绑 codex-gpt 的 ephemeral 参数并在运行期校验');
  assert.equal(acpBranch4.properties.ephemeral, undefined);
});

test('12. v2.4.4 契约增强：dispatch.sourceMode("changes") 四分支互斥与校验、query(projects.includeActivity) 布尔折叠与双次解析幂等', () => {
  // 12a) dispatch 4 形态支持 sourceMode: "changes"，必须同时传 sourceRunId，双次解析幂等
  const validDispatchModes = [
    { requestId: 'sm-1', projectId: 'dev', profile: 'gpt-expert', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-2', projectId: 'dev', purpose: 'review', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-3', projectId: 'dev', profile: 'worker', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
    { requestId: 'sm-4', projectId: 'dev', purpose: 'implement', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' },
  ];
  const dispatchBranches = TOOL_DEFS.find((t) => t.name === 'overseer_dispatch').inputSchema.oneOf;
  assert.equal(dispatchBranches.length, 4);
  for (let i = 0; i < validDispatchModes.length; i += 1) {
    const raw = validDispatchModes[i];
    const parsed = parseInput('dispatch', raw);
    assert.equal(parsed.sourceMode, 'changes');
    assert.equal(parsed.sourceRunId, 'run-wt-1');
    assert.deepEqual(parseInput('dispatch', parsed), parsed);
    assert.equal(canonicalJson(parseInput('dispatch', parsed)), canonicalJson(parsed));

    assert.deepEqual(dispatchBranches[i].properties.sourceMode?.enum, ['changes']);
    const hits = dispatchBranches.map((b, idx) => (matchesObjectSchema(b, raw) ? idx : -1)).filter((idx) => idx >= 0);
    assert.deepEqual(hits, [i], `分支 ${i} 应唯一匹配 sourceMode="changes"`);
  }

  // 省略 sourceMode 时不写入该键
  const omittedMode = parseInput('dispatch', {
    requestId: 'sm-omit',
    projectId: 'dev',
    profile: 'gpt-expert',
    prompt: '常规交接',
    sourceRunId: 'run-wt-1',
  });
  assert.equal('sourceMode' in omittedMode, false);

  // 非法 sourceMode：未传 sourceRunId / 'default' / 非字符串 / 沙龙不允许 sourceMode
  for (const bad of [
    { requestId: 'sm-b1', projectId: 'dev', profile: 'gpt-expert', prompt: '无来源', sourceMode: 'changes' },
    { requestId: 'sm-b2', projectId: 'dev', profile: 'gpt-expert', prompt: '禁止 default', sourceRunId: 'run-1', sourceMode: 'default' },
    { requestId: 'sm-b3', projectId: 'dev', profile: 'gpt-expert', prompt: '非法枚举', sourceRunId: 'run-1', sourceMode: 'report' },
    { requestId: 'sm-b4', projectId: 'dev', profile: 'worker', prompt: '非字符串', sourceRunId: 'run-1', sourceMode: true },
  ]) {
    assert.throws(
      () => parseInput('dispatch', bad),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 sourceMode：${JSON.stringify(bad)}`,
    );
  }
  for (const badSchemaSample of [
    { requestId: 'sm-s1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi', sourceRunId: 'run-1', sourceMode: 'default' },
    { requestId: 'sm-s2', projectId: 'dev', profile: 'worker', prompt: 'hi', sourceRunId: 'run-1', sourceMode: 123 },
  ]) {
    assert.equal(
      dispatchBranches.filter((b) => matchesObjectSchema(b, badSchemaSample)).length,
      0,
      `非法 sourceMode 不得命中任何 Schema 分支：${JSON.stringify(badSchemaSample)}`,
    );
  }
  // case 支持 sourceMode 且与 sourceRunId 成对校验；已退役 op='salon' 拒绝
  assert.throws(
    () => parseInput('salon', { action: 'start', requestId: 'sal-retired' }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
  );
  const caseSource = parseInput('case', {
    action: 'start',
    requestId: 'case-sm-ok',
    template: 'consult',
    projectId: 'dev',
    brief: '参考来源',
    members: [{ id: 'm1', profile: 'gpt-expert' }],
    sourceRunId: 'run-1',
    sourceMode: 'changes',
  });
  assert.equal(caseSource.sourceMode, 'changes');

  // 12b) query(projects) 可选布尔 includeActivity：true 保留，false 折叠省略，非布尔拒 INVALID_INPUT，Schema 严格校验布尔
  const projDefault = parseInput('query', { view: 'projects' });
  const projFalse = parseInput('query', { view: 'projects', includeActivity: false });
  assert.deepEqual(projDefault, { view: 'projects' });
  assert.equal('includeActivity' in projFalse, false);
  assert.deepEqual(projFalse, projDefault);
  assert.deepEqual(parseInput('query', projFalse), projFalse);

  const projTrue = parseInput('query', { view: 'projects', includeActivity: true });
  assert.deepEqual(projTrue, { view: 'projects', includeActivity: true });
  assert.deepEqual(parseInput('query', projTrue), projTrue);
  assert.equal(canonicalJson(parseInput('query', projTrue)), canonicalJson(projTrue));

  for (const badBool of ['true', 'false', 1, 0, null, []]) {
    assert.throws(
      () => parseInput('query', { view: 'projects', includeActivity: badBool }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `includeActivity 应拒绝非布尔值 ${JSON.stringify(badBool)}`,
    );
  }

  const queryBranches = TOOL_DEFS.find((t) => t.name === 'overseer_query').inputSchema.oneOf;
  const projectsBranch = queryBranches.find((b) => b.properties.view?.const === 'projects');
  assert.equal(projectsBranch.properties.includeActivity?.type, 'boolean');
  assert.equal(queryBranches.filter((b) => matchesObjectSchema(b, { view: 'projects', includeActivity: true })).length, 1);
  assert.equal(queryBranches.filter((b) => matchesObjectSchema(b, { view: 'projects', includeActivity: false })).length, 1);
  assert.equal(queryBranches.filter((b) => matchesObjectSchema(b, { view: 'projects', includeActivity: 'true' })).length, 0);
});

test('13. v3.0 新契约：imagePaths（绝对/相对/穿越/超限）、stop(salonId, expectedRevision)、query(projects) 与 includeWorkers 共存', () => {
  // 13a) query(projects)：支持 projectPath 与 includeWorkers/includeActivity 共存，且拒绝已废除的 worktreeForProjectId
  const qCoexist = parseInput('query', {
    view: 'projects',
    projectPath: 'W:\\dev\\repo',
    includeActivity: true,
    includeWorkers: true,
  });
  assert.deepEqual(qCoexist, {
    view: 'projects',
    projectPath: 'W:\\dev\\repo',
    includeActivity: true,
    includeWorkers: true,
  });
  assert.deepEqual(parseInput('query', qCoexist), qCoexist);
  assert.equal(canonicalJson(parseInput('query', qCoexist)), canonicalJson(qCoexist));

  // includeWorkers: false 与 includeActivity: false 折叠省略
  assert.deepEqual(
    parseInput('query', { view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: false, includeWorkers: false }),
    { view: 'projects', projectPath: 'W:\\dev\\repo' },
  );

  for (const badProj of [
    { view: 'projects', worktreeForProjectId: 'dev' },
    { view: 'projects', includeActivity: true, worktreeForProjectId: 'dev' },
    { view: 'projects', projectPath: '\\\\server\\share\\repo' },
    { view: 'projects', projectPath: 'relative/path' },
  ]) {
    assert.throws(
      () => parseInput('query', badProj),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 query(projects)：${JSON.stringify(badProj)}`,
    );
  }

  // 13b) dispatch.imagePaths：绝对/相对/file:// URI 正常通过，穿越/UNC/ADS/超限(5张)拒绝
  const okImages = parseInput('dispatch', {
    requestId: 'img-ok-1',
    profile: 'worker',
    prompt: '查看图片',
    imagePaths: [
      'C:\\outside\\a.png',
      'file:///C:/outside/b.png',
      'assets/sub/c.jpg',
      'assets\\d.png',
    ],
  });
  assert.deepEqual(okImages.imagePaths, [
    'C:\\outside\\a.png',
    'C:\\outside\\b.png',
    'assets/sub/c.jpg',
    'assets/d.png',
  ]);
  assert.deepEqual(parseInput('dispatch', okImages), okImages);

  for (const badImages of [
    ['../escape.png'],
    ['assets/../../escape.png'],
    ['\\\\server\\share\\img.png'],
    ['C:\\img.png:ads'],
    ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'],
    [''],
  ]) {
    assert.throws(
      () => parseInput('dispatch', {
        requestId: 'img-bad-1',
        profile: 'worker',
        prompt: '坏图片',
        imagePaths: badImages,
      }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 imagePaths：${JSON.stringify(badImages)}`,
    );
  }

  // 13c) 旧字段 imageIds / worktreeCheck 已被拒绝
  for (const legacy of [
    { requestId: 'leg-1', profile: 'worker', prompt: 'x', imageIds: ['img-1'] },
    { requestId: 'leg-2', profile: 'worker', purpose: 'research', isolation: 'direct', sourceRunId: 'old-1', worktreeCheck: true, prompt: 'x' },
  ]) {
    assert.throws(
      () => parseInput('dispatch', legacy),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  }

  // 13d) stop(requestId, runId | caseId, expectedRevision?)：两条分支均必填 requestId，runId 分支禁止 expectedRevision
  assert.deepEqual(parseInput('stop', { requestId: 'req-stop-c1', caseId: 'case-1' }), { requestId: 'req-stop-c1', caseId: 'case-1' });
  assert.deepEqual(parseInput('stop', { requestId: 'req-stop-c2', caseId: 'case-1', expectedRevision: 3 }), { requestId: 'req-stop-c2', caseId: 'case-1', expectedRevision: 3 });
  for (const badStop of [
    { runId: 'run-1' },
    { caseId: 'case-1' },
    { caseId: 'case-1', expectedRevision: 3 },
    { requestId: '', runId: 'run-1' },
    { requestId: 'salon.stop.1', caseId: 'case-1' },
    { requestId: 'req-stop-bad-1', caseId: 'case-1', expectedRevision: 0 },
    { requestId: 'req-stop-bad-2', caseId: 'case-1', expectedRevision: -1 },
    { requestId: 'req-stop-bad-3', caseId: 'case-1', expectedRevision: 1.5 },
    { requestId: 'req-stop-bad-4', caseId: 'case-1', expectedRevision: '3' },
    { requestId: 'req-stop-bad-5', runId: 'run-1', expectedRevision: 1 },
  ]) {
    assert.throws(
      () => parseInput('stop', badStop),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 stop：${JSON.stringify(badStop)}`,
    );
  }
  const stopToolBranches = TOOL_DEFS.find((t) => t.name === 'overseer_stop').inputSchema.oneOf;
  assert.equal(stopToolBranches.length, 2);
  assert.equal(
    stopToolBranches.filter((b) => matchesObjectSchema(b, { requestId: 'r1', runId: 'run-1' })).length,
    1,
  );
  assert.equal(
    stopToolBranches.filter((b) => matchesObjectSchema(b, { requestId: 'r2', caseId: 'case-1', expectedRevision: 2 })).length,
    1,
  );
  assert.equal(
    stopToolBranches.filter((b) => matchesObjectSchema(b, { runId: 'run-1' })).length,
    0,
  );
  assert.equal(
    stopToolBranches.filter((b) => matchesObjectSchema(b, { caseId: 'case-1' })).length,
    0,
  );
  const boardWithCasesCursor = parseInput('board_list', { scope: 'all', casesCursor: 'case-cur-2' });
  assert.deepEqual(boardWithCasesCursor, { scope: 'all', casesCursor: 'case-cur-2', limit: 30 });
  assert.deepEqual(parseInput('board_list', boardWithCasesCursor), boardWithCasesCursor);
  assert.ok(TOOL_DEFS.find((t) => t.name === 'overseer_board_list').inputSchema.properties.casesCursor);

  const queryBranches = TOOL_DEFS.find((t) => t.name === 'overseer_query').inputSchema.oneOf;
  assert.equal(queryBranches.length, 11);
  const projectsBranch = queryBranches.find((b) => b.properties.view?.const === 'projects');
  assert.equal(projectsBranch.properties.worktreeForProjectId, undefined);
  assert.equal(projectsBranch.properties.projectPath?.type, 'string');
  assert.equal(
    queryBranches.filter((b) => matchesObjectSchema(b, { view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: true, includeWorkers: true })).length,
    1,
  );
});

test('14. 内置槽位改绑注册表感知路由：registry 生效边界与 deferSlotAdapterValidation 透传', () => {
  const reboundRegistry = {
    byId: {
      worker: { id: 'worker', label: 'Hermes 主力', adapter: 'hermes-acp', role: 'hermes', access: 'workspace-write', model: null, effort: null, mode: null },
      'heavy-worker': { id: 'heavy-worker', label: 'GPT 重度', adapter: 'codex-gpt', role: 'gpt', access: 'workspace-write', model: null, effort: null, mode: null },
      'gpt-expert': { id: 'gpt-expert', label: 'AGY 专家', adapter: 'agy-acp', role: 'acp', access: 'workspace-write', model: 'gemini-4-neon', effort: 'xhigh', mode: 'auto' },
    },
  };

  // resolveExecutionProfile 必须透传 registry
  assert.equal(resolveExecutionProfile({ profile: 'worker', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'hermes-acp');
  assert.equal(resolveExecutionProfile({ profile: 'heavy-worker', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'codex-gpt');
  assert.equal(resolveExecutionProfile({ profile: 'gpt-expert', purpose: 'implement' }, { registry: reboundRegistry }).adapter, 'agy-acp');
  assert.equal(resolveExecutionProfile({ profile: 'gpt-expert', purpose: 'review' }, { registry: reboundRegistry }).adapter, 'agy-acp');

  // parseInput('dispatch', ..., { registry }) 按实际 adapter 放行与拦截
  const hOk = parseInput('dispatch', { requestId: 'rb-h-1', profile: 'worker', purpose: 'review', isolation: 'direct', scope: ['src/'], prompt: '复核' }, { registry: reboundRegistry });
  assert.equal(hOk.purpose, 'review');
  assert.throws(
    () => parseInput('dispatch', { requestId: 'rb-h-img', profile: 'worker', imagePaths: ['a.png'], prompt: '看图' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => parseInput('dispatch', { requestId: 'rb-h-thr', profile: 'worker', threadId: 't-1', prompt: '续聊' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  const gOk = parseInput('dispatch', { requestId: 'rb-g-1', profile: 'heavy-worker', threadId: 't-1', prompt: '续聊' }, { registry: reboundRegistry });
  assert.equal(gOk.purpose, 'research');
  assert.throws(
    () => parseInput('dispatch', { requestId: 'rb-g-impl', profile: 'heavy-worker', purpose: 'implement', prompt: '改代码' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => parseInput('dispatch', { requestId: 'rb-g-iso', profile: 'heavy-worker', isolation: 'direct', prompt: '分析' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  const aOk = parseInput('dispatch', { requestId: 'rb-a-1', profile: 'gpt-expert', purpose: 'implement', isolation: 'direct', imagePaths: ['a.png'], prompt: '改图' }, { registry: reboundRegistry });
  assert.equal(aOk.profile, 'gpt-expert');
  assert.throws(
    () => parseInput('dispatch', { requestId: 'rb-a-thr', profile: 'gpt-expert', threadId: 't-1', prompt: '续聊' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // deferSlotAdapterValidation 不伪造 purpose/profile，但仍拦截非法字段与互斥
  const deferred = parseInput('dispatch', { requestId: 'def-1', profile: 'worker', prompt: 'hi' }, { deferSlotAdapterValidation: true });
  assert.equal('purpose' in deferred, false);
  assert.equal(deferred.profile, 'worker');
  assert.throws(
    () => parseInput('dispatch', { requestId: 'def-bad', profile: 'worker', threadId: 't-1', ephemeral: true, prompt: 'hi' }, { deferSlotAdapterValidation: true }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => parseInput('dispatch', { requestId: 'def-leg', profile: 'hydrogen-high', prompt: 'hi' }, { deferSlotAdapterValidation: true }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 回归 B3：deferred 透传边界保留 ephemeral: false，到 Sidecar 按实时驱动校验时非 codex-gpt 必须严格拒收
  const defEphFalse = parseInput(
    'dispatch',
    { requestId: 'def-eph-f', profile: 'worker', ephemeral: false, prompt: 'hi' },
    { deferSlotAdapterValidation: true },
  );
  assert.equal(defEphFalse.ephemeral, false);
  assert.equal('ephemeral' in defEphFalse, true);
  assert.throws(
    () => parseInput('dispatch', defEphFalse, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    'hermes-acp 槽位收到经 deferred 透传的 ephemeral: false 必须拒收',
  );
  assert.throws(
    () => parseInput('dispatch', { ...defEphFalse, profile: 'gpt-expert' }, { registry: reboundRegistry }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    'agy-acp 槽位收到经 deferred 透传的 ephemeral: false 必须拒收',
  );
  const codexFolded = parseInput('dispatch', { ...defEphFalse, profile: 'heavy-worker' }, { registry: reboundRegistry });
  assert.equal('ephemeral' in codexFolded, false, 'codex-gpt 槽位收到 ephemeral: false 仍应折叠省略');
});
