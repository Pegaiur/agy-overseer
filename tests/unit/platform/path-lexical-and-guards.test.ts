// tests/unit/platform/path-lexical-and-guards.test.ts — Wave 1a 词法叶模块、路径守卫、foldFrozenCwdKey、isSamePhysicalCheckout、kernel-mutex 与 hermes-exe 回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  assertAbsoluteLocalPathOrFileUri,
  assertIsolatedNextDataDir,
  assertSafeLocalPath,
  classifyUnsafeLocalPath,
  decodeLocalPathOrFileUri,
  foldFrozenCwdKey,
  foldPathKey,
  foldPhysicalCheckoutKey,
  hasNtfsAdsSyntax,
  isDevicePath,
  isExtendedLocalDrivePath,
  isNativeAbsoluteLocalPath,
  isSamePhysicalCheckout,
  isUncOrNetworkPath,
  isWithinRootWin,
  makeSafeMemorySegment,
  normalizeExplicitHermesHome,
  normalizeWinPath,
  resolveHermesMemoryKey,
  resolveKernelMutexPath,
} from '@ovsr/platform';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('path-lexical：UNC / 设备路径 / NTFS ADS 精准拦截与合法路径放行', () => {
  // 词法基础
  assert.equal(normalizeWinPath('\\\\?\\c:\\Repo\\Sub\\..\\Dir\\'), 'C:/Repo/Dir');
  assert.equal(normalizeWinPath('\\\\?\\UNC\\srv\\share\\dir\\'), '//srv/share/dir');
  assert.equal(foldPathKey('C:\\Repo\\Sub\\', 'win32'), 'c:/repo/sub');
  assert.equal(isWithinRootWin('c:/repo/a', 'C:\\REPO\\'), true);
  assert.equal(isWithinRootWin('C:\\Repo2\\a', 'C:\\Repo'), false);

  // UNC / 网络路径拦截
  for (const unc of [
    '\\\\server\\share',
    '//server/share',
    '\\/server/share',
    '/\\server/share',
    '\\\\?\\UNC\\server\\share',
    '\\\\?\\unc\\server\\share',
    '//?/UNC/server/share',
    '\\\\.\\UNC\\server\\share',
    'file:////server/share',
    'file://server/share/repo',
    'file://localhost//server/share',
  ]) {
    assert.equal(isUncOrNetworkPath(unc), true, `应识别为 UNC/网络路径：${unc}`);
    assert.equal(classifyUnsafeLocalPath(unc, 'win32'), 'unc_or_network_path', `应归类为 unc_or_network_path：${unc}`);
    assert.throws(
      () => assertSafeLocalPath(unc, { platform: 'win32', fieldName: 'projectPath' }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'unc_or_network_path',
    );
  }

  // 设备命名空间路径拦截
  for (const dev of [
    '\\\\.\\pipe\\ovsr',
    '\\\\.\\C:\\repo',
    '\\\\.\\PHYSICALDRIVE0',
    '//./pipe/ovsr',
    '\\\\?\\pipe\\ovsr',
    '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\repo',
    '\\\\?\\C:foo',
    '//?/C:/repo',
  ]) {
    assert.equal(isDevicePath(dev), true, `应识别为设备路径：${dev}`);
    assert.equal(classifyUnsafeLocalPath(dev, 'win32'), 'device_path', `应归类为 device_path：${dev}`);
  }

  // NTFS ADS 拦截（Windows 盘符路径跨平台均拦截；win32 相对路径含 `:` 拦截）
  for (const ads of [
    '\\\\?\\C:\\a\\b:$DATA',
    'C:\\repo:ads',
    'C:/repo:stream:$DATA',
    'C:\\repo\\file.txt:Zone.Identifier',
  ]) {
    assert.equal(hasNtfsAdsSyntax(ads, 'win32'), true, `win32 应拦截 ADS：${ads}`);
    assert.equal(hasNtfsAdsSyntax(ads, 'linux'), true, `linux 下盘符 ADS 仍应拦截：${ads}`);
    assert.equal(classifyUnsafeLocalPath(ads, 'linux'), 'ntfs_ads');
  }
  assert.equal(hasNtfsAdsSyntax('relative:stream', 'win32'), true);
  assert.equal(hasNtfsAdsSyntax(':hidden', 'win32'), true);

  // 合法路径放行
  assert.equal(isExtendedLocalDrivePath('\\\\?\\C:\\repo'), true);
  assert.equal(isExtendedLocalDrivePath('\\\\?\\UNC\\srv\\share'), false);
  for (const okWin of ['C:\\repo', 'C:\\', '\\\\?\\C:\\repo', '\\\\?\\C:\\', 'c:/repo/sub']) {
    assert.equal(classifyUnsafeLocalPath(okWin, 'win32'), null, `合法 Windows 路径应放行：${okWin}`);
    assert.equal(isNativeAbsoluteLocalPath(okWin, 'win32'), true);
  }
  assert.equal(isUncOrNetworkPath('file:///C:/repo'), false);
  assert.equal(isUncOrNetworkPath('file://LOCALHOST/C:/repo'), false);
  assert.equal(classifyUnsafeLocalPath('file:///C:/repo', 'win32'), null);
  assert.equal(classifyUnsafeLocalPath('file://LOCALHOST/C:/repo', 'win32'), null);
  assert.equal(classifyUnsafeLocalPath('file://LOCALHOST/C:/repo', 'linux'), null);
  assert.equal(classifyUnsafeLocalPath('file://LOCALHOST/C:/repo%3Aads', 'win32'), 'ntfs_ads');
  assert.equal(classifyUnsafeLocalPath('file://LOCALHOST/C:/repo%3Aads', 'linux'), 'ntfs_ads');
  assert.equal(classifyUnsafeLocalPath('file:///C:/repo%3Aads', 'linux'), 'ntfs_ads');
  assert.equal(classifyUnsafeLocalPath('file:///C:%5Crepo%3Aads', 'linux'), 'ntfs_ads');
  assert.equal(classifyUnsafeLocalPath('file:///C:%5Crepo', 'linux'), null);
  assert.equal(classifyUnsafeLocalPath('file:///tmp/repo:2026', 'linux'), null);

  // 非 win32 含 `:` 的纯 POSIX 路径放行
  assert.equal(hasNtfsAdsSyntax('/tmp/repo:2026', 'linux'), false);
  assert.equal(hasNtfsAdsSyntax('foo:bar', 'linux'), false);
  assert.equal(classifyUnsafeLocalPath('/tmp/repo:2026', 'linux'), null);
  assert.equal(classifyUnsafeLocalPath('foo:bar', 'darwin'), null);
  assert.equal(isNativeAbsoluteLocalPath('/tmp/repo:2026', 'linux'), true);
});

test('layout：decodeLocalPathOrFileUri / assertAbsoluteLocalPathOrFileUri 解码后守卫与 normalizeForComparison 剥 \\\\?\\', () => {
  // 拒收各类 UNC / 设备 / 解码后 ADS / file:////server/share
  for (const [bad, expectedReason] of [
    ['file:////server/share', 'unc_or_network_path'],
    ['file://example.invalid/share/repo', 'remote_file_uri_host'],
    ['file:///C:/repo%3Aads', 'ntfs_ads'],
    ['file://LOCALHOST/C:/repo%3A$DATA', 'ntfs_ads'],
    ['\\\\server\\share', 'unc_or_network_path'],
    ['//server/share', 'unc_or_network_path'],
    ['\\\\?\\UNC\\server\\share', 'unc_or_network_path'],
    ['\\\\.\\pipe\\foo', 'device_path'],
    ['\\\\?\\C:\\a\\b:$DATA', 'ntfs_ads'],
  ] as const) {
    assert.throws(
      () => decodeLocalPathOrFileUri(bad, 'projectPath'),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === expectedReason,
      `decodeLocalPathOrFileUri 应拒绝 ${bad} (${expectedReason})`,
    );
    assert.throws(
      () => assertAbsoluteLocalPathOrFileUri(bad, 'projectPath'),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === expectedReason,
    );
  }

  // assertAbsoluteLocalPathOrFileUri 额外拒绝相对路径、Windows 驱动器相对路径 C:foo 与当前盘根路径 \repo（win32 含 /repo）
  const relativeCases = ['.', './repo', '../repo', 'C:foo', '\\repo'];
  if (process.platform === 'win32') {
    relativeCases.push('file:///C:foo', '/repo');
  }
  for (const rel of relativeCases) {
    assert.throws(
      () => assertAbsoluteLocalPathOrFileUri(rel, 'projectPath'),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'relative_project_path',
      `assertAbsoluteLocalPathOrFileUri 应拒绝相对/驱动器相对/当前盘根路径：${rel}`,
    );
  }
  if (process.platform !== 'win32') {
    // POSIX 下 file:///C:foo 解码为合法绝对路径 /C:foo
    assert.equal(assertAbsoluteLocalPathOrFileUri('file:///C:foo', 'projectPath'), '/C:foo');
  }

  // 放行合法扩展本地路径与 LOCALHOST file:// URI
  assert.equal(assertAbsoluteLocalPathOrFileUri('\\\\?\\C:\\repo', 'projectPath'), '\\\\?\\C:\\repo');
  assert.equal(assertAbsoluteLocalPathOrFileUri('C:\\repo', 'projectPath'), 'C:\\repo');
  if (process.platform === 'win32') {
    assert.equal(assertAbsoluteLocalPathOrFileUri('file:///C:/repo', 'projectPath'), 'C:\\repo');
    assert.equal(assertAbsoluteLocalPathOrFileUri('file://LOCALHOST/C:/repo', 'projectPath'), 'C:\\repo');
  } else {
    assert.equal(assertAbsoluteLocalPathOrFileUri('file:///tmp/repo', 'projectPath'), '/tmp/repo');
    assert.equal(assertAbsoluteLocalPathOrFileUri('file://LOCALHOST/C:/repo', 'projectPath'), '/C:/repo');
  }

  // assertIsolatedNextDataDir：仅对单侧添加 \\?\ 前缀与尾斜杠（非对称场景），旧实现无法匹配，新实现须命中禁区
  const tmpHome = makeTempDir('ovsr-layout-home-');
  const tmpRoot = makeTempDir('ovsr-layout-root-');
  try {
    const activeDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer');
    fs.mkdirSync(activeDir, { recursive: true });
    const subCandidate = path.join(activeDir, 'sub');
    const normSubCandidate = path.resolve(subCandidate).toLowerCase();
    const wrapExtended = (p: string): string => {
      if (process.platform === 'win32') {
        const resolved = path.resolve(p);
        return resolved.startsWith('\\\\?\\') ? resolved : `\\\\?\\${resolved}\\`;
      }
      return `${path.resolve(p)}/`;
    };
    const fakeCandidateOnlyExtended = (p: string): string => {
      const resolved = path.resolve(p);
      return resolved.toLowerCase() === normSubCandidate ? wrapExtended(resolved) : resolved;
    };
    assert.throws(
      () => assertIsolatedNextDataDir(subCandidate, tmpHome, fakeCandidateOnlyExtended),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      '仅候选路径带扩展前缀/尾斜杠时仍须命中禁区',
    );
    const fakeBaseOnlyExtended = (p: string): string => {
      const resolved = path.resolve(p);
      if (resolved.toLowerCase() === path.resolve(tmpHome).toLowerCase()) {
        return wrapExtended(resolved);
      }
      return resolved;
    };
    assert.throws(
      () => assertIsolatedNextDataDir(activeDir, tmpHome, fakeBaseOnlyExtended),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      '仅禁区基目录带扩展前缀/尾斜杠时仍须命中禁区',
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workspace：foldFrozenCwdKey 去 existsSync 短路解析已删子目录、跨平台零误调 realpath，以及 isSamePhysicalCheckout 单源语义', () => {
  const samePlat = process.platform;
  const otherPlat: NodeJS.Platform = samePlat === 'win32' ? 'linux' : 'win32';
  const calls: string[] = [];

  if (samePlat === 'win32') {
    const resolvedKey = foldFrozenCwdKey(
      'C:\\SHORT~1\\deleted-sub\\leaf',
      'win32',
      (p) => {
        calls.push(p);
        if (p.toLowerCase() === 'c:\\short~1') return 'C:\\LongWorkspaceDir';
        throw new Error('ENOENT');
      },
    );
    assert.equal(resolvedKey, 'c:/longworkspacedir/deleted-sub/leaf');
    assert.ok(calls.length >= 1, '已删子目录仍必须回溯祖先调用 resolveReal');

    // 跨平台合成路径与非法路径绝不误调本机 resolveReal 或拼入 process.cwd()
    calls.length = 0;
    assert.equal(foldFrozenCwdKey('/posix/repo/sub/', 'win32', (p) => { calls.push(p); return p; }), '/posix/repo/sub');
    assert.equal(foldFrozenCwdKey('C:foo', 'win32', (p) => { calls.push(p); return p; }), 'c:foo');
    assert.equal(foldFrozenCwdKey('\\\\server\\share\\dir', 'win32', (p) => { calls.push(p); return p; }), '//server/share/dir');
    assert.equal(foldFrozenCwdKey('C:\\OTHER\\sub', otherPlat, (p) => { calls.push(p); return p; }), 'c:/other/sub');
    assert.equal(calls.length, 0, '跨平台合成路径与非本机绝对路径绝不能调用 resolveReal');

    const mapAlias = (p: string) => {
      const clean = p.replace(/^\\\\\?\\/, '');
      if (clean.toLowerCase().startsWith('c:\\junction-wt1')) {
        return `C:\\RealWT1${clean.slice('C:\\junction-wt1'.length)}`;
      }
      return p;
    };
    assert.equal(foldPhysicalCheckoutKey('git:C:\\Junction-WT1\\', 'win32', mapAlias), 'git:c:/realwt1');
    assert.equal(foldPhysicalCheckoutKey('dir:\\\\?\\C:\\Junction-WT1\\', 'win32', mapAlias), 'dir:c:/realwt1');
    assert.equal(foldPhysicalCheckoutKey('git:', 'win32', mapAlias), 'git:');

    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: 'C:\\Junction-WT1',
        sourceCheckoutKey: 'git:C:\\Junction-WT1',
        targetCheckoutRoot: 'C:\\RealWT1',
        targetCheckoutKey: 'git:C:\\RealWT1',
        platform: 'win32',
        resolveReal: mapAlias,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: 'C:\\RealWT1',
        sourceCheckoutKey: 'git:C:\\RealWT1',
        targetCheckoutRoot: 'C:\\RealWT2',
        targetCheckoutKey: 'git:C:\\RealWT2',
        platform: 'win32',
        resolveReal: mapAlias,
      }),
      false,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutKey: 'git:C:\\Junction-WT1',
        targetCheckoutKey: 'git:C:\\RealWT1',
        platform: 'win32',
        resolveReal: mapAlias,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutKey: 'dir:C:\\RealWT1',
        targetCheckoutKey: 'dir:C:\\RealWT1',
        platform: 'win32',
        resolveReal: mapAlias,
      }),
      false,
    );
  } else {
    const resolvedKey = foldFrozenCwdKey(
      '/tmp/link-dir/deleted-sub',
      samePlat,
      (p) => {
        calls.push(p);
        if (p === '/tmp/link-dir') return '/tmp/real-dir';
        throw new Error('ENOENT');
      },
    );
    assert.equal(resolvedKey, '/tmp/real-dir/deleted-sub');
    assert.ok(calls.length >= 1);

    calls.length = 0;
    assert.equal(foldFrozenCwdKey('C:\\Repo\\Sub\\', 'win32', (p) => { calls.push(p); return p; }), 'c:/repo/sub');
    assert.equal(calls.length, 0);
  }
});

test('kernel-mutex：常规路径、尾斜杠、\\\\?\\ 扩展路径与真实仓库目录链接算出同一锁端点', () => {
  const realDir = path.join(REPO_ROOT, 'packages', 'protocol');
  const linkedDir = path.join(REPO_ROOT, 'node_modules', '@ovsr', 'protocol');
  const base = resolveKernelMutexPath(realDir);
  const trailing = resolveKernelMutexPath(`${realDir}${path.sep}`);
  assert.equal(trailing, base);
  assert.equal(resolveKernelMutexPath(linkedDir), base);

  if (process.platform === 'win32') {
    const extended = resolveKernelMutexPath(`\\\\?\\${realDir}\\`);
    assert.equal(extended, base);
    assert.equal(resolveKernelMutexPath(`\\\\?\\${linkedDir}\\`), base);
  }
});

test('hermes-exe：normalizeExplicitHermesHome 拦截 UNC/设备/ADS 并走 realpathSafe；resolveHermesMemoryKey 零磁盘词法规范化', () => {
  // 拒收 UNC / 设备 / NTFS ADS / percent 绕过 / 控制字符
  for (const bad of [
    '\\\\server\\share\\hermes',
    '//server/share/hermes',
    '\\\\?\\UNC\\server\\share',
    '\\\\.\\pipe\\hermes',
    '%5c%5cevil%5cshare',
    'C:\\hermes:ads',
    'C:\\hermes%3Aads',
    '\\\\?\\C:\\a\\b:$DATA',
    'C:\\hermes%00bad',
    'file://LOCALHOST/C:/repo%3Aads',
    'file:///C:/repo%3Aads',
    'file://evil.example/share/hermes',
    'file:////server/share/hermes',
  ]) {
    assert.throws(
      () => normalizeExplicitHermesHome(bad),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'invalid_hermes_home',
      `normalizeExplicitHermesHome 应拒绝：${bad}`,
    );
  }

  // 复用仓内真实目录链接（node_modules/@ovsr/protocol -> packages/protocol）验证 realpathSafe 收敛
  const realTarget = path.join(REPO_ROOT, 'packages', 'protocol');
  const linkedTarget = path.join(REPO_ROOT, 'node_modules', '@ovsr', 'protocol');
  const expectedReal = fs.realpathSync.native(realTarget);
  if (process.platform === 'win32') {
    const extOk = normalizeExplicitHermesHome(`\\\\?\\${realTarget}\\`);
    assert.equal(extOk?.toLowerCase(), expectedReal.toLowerCase());
    const uriSlash = realTarget.replaceAll('\\', '/');
    const localhostUriOk = normalizeExplicitHermesHome(`file://LOCALHOST/${uriSlash}`);
    assert.equal(localhostUriOk?.toLowerCase(), expectedReal.toLowerCase());
  } else {
    const localhostUriOk = normalizeExplicitHermesHome(`file://LOCALHOST${realTarget}`);
    assert.equal(localhostUriOk, expectedReal);
  }
  assert.equal(normalizeExplicitHermesHome(linkedTarget), expectedReal);

  // resolveHermesMemoryKey project 域零磁盘纯词法规范化且保持 git:w:/repo 哈希稳定
  const expectedStable = `hermes:project:${makeSafeMemorySegment('git:w:/repo')}`;
  assert.equal(
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', checkoutKey: 'git:w:/repo' }).memoryKey,
    expectedStable,
  );
  assert.equal(
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', checkoutKey: 'git:W:\\Repo\\' }).memoryKey,
    expectedStable,
  );
  assert.equal(
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', checkoutKey: 'git:\\\\?\\W:\\Repo\\' }).memoryKey,
    expectedStable,
  );
  assert.equal(
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', cwd: 'W:\\Repo\\' }).memoryKey,
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', cwd: 'w:/repo' }).memoryKey,
  );
  assert.equal(
    resolveHermesMemoryKey({ runId: 'r1', runMemoryScope: 'project', projectId: 'Proj-Alpha' }).memoryKey,
    `hermes:project:${makeSafeMemorySegment('Proj-Alpha')}`,
  );
});
