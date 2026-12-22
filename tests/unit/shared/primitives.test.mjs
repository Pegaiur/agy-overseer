// tests/unit/shared/primitives.test.mjs — src/shared/primitives.mjs 跨平台纯原语、常量与脱敏口径单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as sharedPrimitives from '../../../src/shared/primitives.mjs';

test('1. src/shared/primitives.mjs 原语、常量与脱敏口径完整', () => {
  const {
    MAX_FROZEN_ADDED_FILE_BYTES,
    RESERVED_WIN_NAMES,
    SAFE_MODEL_DISPLAY_RE,
    isHighSurrogate,
    isNetworkPath,
    isPlainObject,
    isSameOrAncestorWin,
    pickNonEmptyString,
    redactSensitiveText,
  } = sharedPrimitives;

  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(new Date()), false);
  class Sample {}
  assert.equal(isPlainObject(new Sample()), false);

  assert.equal(Object.isFrozen(RESERVED_WIN_NAMES), true);
  for (const name of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9']) {
    assert.equal(RESERVED_WIN_NAMES.has(name), true);
  }
  assert.equal(RESERVED_WIN_NAMES.size, 22);

  assert.equal(isNetworkPath('\\\\server\\share\\a'), true);
  assert.equal(isNetworkPath('\\\\?\\UNC\\server\\share'), true);
  assert.equal(isNetworkPath('\\\\.\\Pipe\\x'), true);
  assert.equal(isNetworkPath('\\\\?\\C:\\repo\\file.js'), false);
  assert.equal(isNetworkPath('C:\\repo\\file.js'), false);

  assert.equal(isHighSurrogate(0xd83d), true);
  assert.equal(isHighSurrogate(0xde00), false);
  assert.equal(isHighSurrogate(0x0041), false);

  assert.equal(pickNonEmptyString('', '   ', null, '  hit  ', 'other'), 'hit');
  assert.equal(pickNonEmptyString('', undefined, 123), null);

  assert.equal(isSameOrAncestorWin('C:\\', 'c:\\repo\\a'), true);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'c:\\REPO\\sub'), true);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'C:\\repo2\\sub'), false);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'C:\\repo'), true);

  assert.equal(MAX_FROZEN_ADDED_FILE_BYTES, 1024 * 1024);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('gpt-5.4-codex'), true);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('org/model:v1@2026'), true);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('bad model\n'), false);

  const sample = [
    'hdr=Bearer abcdef123456\0',
    'openai=sk-1234567890abcdef',
    'google=AIzaSyAbCdEfGhIjKlMnOpQr',
    'ANTIGRAVITY_CSRF_TOKEN=supersecretvalue',
    'ANTIGRAVITY_API_KEY: "anothersecret"',
    'api_key=rawkeyvalue password=hunter2',
  ].join('\n');
  const redacted = redactSensitiveText(sample);
  assert.equal(redacted.includes('\0'), false);
  assert.equal(redacted.includes('\n'), true);
  for (const leaked of [
    'abcdef123456',
    'sk-1234567890abcdef',
    'AIzaSyAbCdEfGhIjKlMnOpQr',
    'supersecretvalue',
    'anothersecret',
    'rawkeyvalue',
    'hunter2',
  ]) {
    assert.equal(redacted.includes(leaked), false, `敏感串未被脱敏: ${leaked}`);
  }
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /ANTIGRAVITY_CSRF_TOKEN=\[REDACTED\]/);

  assert.equal(Object.isFrozen(sharedPrimitives.EXIT_CLASSES), true);
  assert.deepEqual(sharedPrimitives.EXIT_CLASSES, ['converged', 'needs_ruling', 'fault', 'interrupted']);
  assert.deepEqual(sharedPrimitives.SUGGESTED_ACTIONS, [
    'close',
    'resume',
    'resume:rework',
    'resume:review',
    'resume:publish',
    'release',
  ]);
  assert.equal(sharedPrimitives.isSuggestedAction('resume:rework'), true);
  assert.equal(sharedPrimitives.isSuggestedAction('merge'), false);
  assert.deepEqual(sharedPrimitives.SALON_END_MODES, ['unanimous', 'explicit']);
  assert.deepEqual(sharedPrimitives.PROTOCOL_STAGES, [
    'single',
    'consult',
    'implement',
    'review',
    'rework',
    'salon_blind',
    'salon_turn',
  ]);
  assert.deepEqual(sharedPrimitives.REVIEW_OUTCOMES, ['approve', 'changes_requested', 'unverified']);
  assert.deepEqual(sharedPrimitives.REWORK_OUTCOMES, ['changed', 'disputed', 'no_change']);
  assert.deepEqual(sharedPrimitives.COMPLETE_OUTCOMES, [
    'approve',
    'changes_requested',
    'unverified',
    'changed',
    'disputed',
    'no_change',
  ]);
  assert.equal(sharedPrimitives.isExitClass('needs_ruling'), true);
  assert.equal(sharedPrimitives.isExitClass('unknown'), false);
  assert.equal(sharedPrimitives.isSalonEndMode('unanimous'), true);
  assert.equal(sharedPrimitives.isSalonEndMode('auto'), false);
  assert.equal(sharedPrimitives.isProtocolStage('salon_blind'), true);
  assert.equal(sharedPrimitives.isProtocolStage('bad_stage'), false);
  assert.equal(sharedPrimitives.isReviewOutcome('approve'), true);
  assert.equal(sharedPrimitives.isReviewOutcome('changed'), false);
  assert.equal(sharedPrimitives.isReworkOutcome('disputed'), true);
  assert.equal(sharedPrimitives.isReworkOutcome('approve'), false);
  assert.equal(sharedPrimitives.isCompleteOutcome('no_change'), true);
  assert.equal(sharedPrimitives.isCompleteOutcome('lgtm'), false);

  // 确认带 /g 状态的正则常量不再导出
  for (const name of [
    'BEARER_TOKEN_RE',
    'SK_API_KEY_RE',
    'AIZA_API_KEY_RE',
    'ANTIGRAVITY_ENV_SECRET_RE',
    'ANTIGRAVITY_COLON_SECRET_RE',
    'SECRET_KV_RE',
  ]) {
    assert.equal(Object.hasOwn(sharedPrimitives, name), false, `不应导出有状态正则: ${name}`);
  }
});

test('2. truncateHeadTail 保留头部上下文与尾部诊断关键字且不超长度上限/不切半代理对', () => {
  const { truncateHeadTail } = sharedPrimitives;
  assert.equal(truncateHeadTail('short', 20), 'short');
  const longErr = `[worktrees] 创建隔离 worktree 失败: ${'a/very/long/segment/'.repeat(20)}already exists (EPERM)`;
  const truncated = truncateHeadTail(longErr, 120);
  assert.ok(truncated.length <= 120);
  assert.ok(truncated.startsWith('[worktrees] 创建隔离 worktree 失败:'));
  assert.ok(truncated.includes('…'));
  assert.ok(truncated.endsWith('already exists (EPERM)'));

  const emoji = 'prefix-' + '😀'.repeat(30) + '-ENOENT';
  const emojiCut = truncateHeadTail(emoji, 30);
  assert.ok(emojiCut.length <= 30);
  assert.ok(emojiCut.endsWith('-ENOENT'));
  for (let i = 0; i < emojiCut.length; i += 1) {
    const code = emojiCut.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = emojiCut.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, '不应产生孤立高代理项');
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), '不应产生孤立低代理项');
    }
  }
});
