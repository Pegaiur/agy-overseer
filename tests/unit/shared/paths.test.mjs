// tests/unit/shared/paths.test.mjs — src/shared/paths.mjs 纯路径词法计算跨平台单元测试（零 FS/进程副作用）。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as sharedPaths from '../../../src/shared/paths.mjs';

test('1. src/shared/paths.mjs 保持纯路径词法计算，精确导出 3 个符号', () => {
  assert.deepEqual(
    Object.keys(sharedPaths).sort(),
    ['isNetworkPath', 'isWithinRootWin', 'normalizeWinPath'],
  );
});

test('2. normalizeWinPath 与 isWithinRootWin 跨平台纯词法规范化与边界判定', () => {
  const { isNetworkPath, isWithinRootWin, normalizeWinPath } = sharedPaths;
  assert.equal(normalizeWinPath('\\\\?\\c:\\Users\\demo\\sub\\..\\repo\\'), 'C:\\Users\\demo\\repo');
  assert.equal(normalizeWinPath('d:/work/app/'), 'D:\\work\\app');
  assert.equal(normalizeWinPath('c:\\'), 'C:\\');
  assert.equal(normalizeWinPath('\\\\?\\UNC\\server\\share\\x'), '\\\\server\\share\\x');
  assert.throws(() => normalizeWinPath(''));
  assert.throws(() => normalizeWinPath('C:\\repo\0evil'));

  assert.equal(isWithinRootWin('C:\\repo\\sub\\a.mjs', 'c:\\REPO'), true);
  assert.equal(isWithinRootWin('C:\\repo', 'C:\\repo'), true);
  assert.equal(isWithinRootWin('C:\\repo2\\a.mjs', 'C:\\repo'), false);
  assert.equal(isWithinRootWin('C:\\repo\\a.mjs', 'C:\\'), true);

  assert.equal(isNetworkPath('\\\\server\\share\\a'), true);
  assert.equal(isNetworkPath('\\\\?\\C:\\repo\\a'), false);
});
