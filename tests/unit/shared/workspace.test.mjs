// 纯工作区词法与双坐标换算单元测试（跨平台纯共享层，零 sqlite/http/child_process 与零 FS/进程副作用）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateUniqueProjectId,
  computeCheckoutKey,
  computeCwdRel,
  computeRepoKey,
  decodeWorkspaceInputPath,
  deriveProjectIdSlug,
  foldPathForCompare,
  hasCheckoutOverlap,
  isSameOrAncestorPath,
  pathsOverlap,
  toCheckoutRelPath,
  toCwdRelPath,
  workspaceDisplayName,
} from '../../../src/shared/workspace.mjs';

test('1. decodeWorkspaceInputPath 支持原生绝对路径与 file:// URI，拒绝网络/ADS/控制字符/相对路径', () => {
  const winUri = decodeWorkspaceInputPath('file:///C:/dev/my%20repo/', { platform: 'win32' });
  assert.equal(winUri.ok, true);
  assert.equal(winUri.path, 'C:\\dev\\my repo');
  assert.equal(winUri.fromFileUri, true);
  assert.equal(winUri.winMode, true);

  const extDrive = decodeWorkspaceInputPath('\\\\?\\D:\\work\\sub\\..\\repo\\', { platform: 'win32' });
  assert.equal(extDrive.ok, true);
  assert.equal(extDrive.path, 'D:\\work\\repo');

  const posix = decodeWorkspaceInputPath('file://localhost/tmp/DemoRepo/', { platform: 'linux' });
  assert.equal(posix.ok, true);
  assert.equal(posix.path, '/tmp/DemoRepo');
  assert.equal(posix.winMode, false);

  assert.equal(decodeWorkspaceInputPath('file://remote.host/share/repo', { platform: 'win32' }).reason, 'network');
  assert.equal(decodeWorkspaceInputPath('\\\\server\\share\\repo', { platform: 'win32' }).reason, 'network');
  assert.equal(decodeWorkspaceInputPath('\\\\?\\UNC\\server\\share\\repo', { platform: 'win32' }).reason, 'network');
  assert.equal(decodeWorkspaceInputPath('C:\\repo\\file:stream', { platform: 'win32' }).reason, 'ads');
  assert.equal(decodeWorkspaceInputPath('C:\\repo\nline', { platform: 'win32' }).reason, 'control_char');
  assert.equal(decodeWorkspaceInputPath('relative/path', { platform: 'win32' }).reason, 'not_absolute');
  assert.equal(decodeWorkspaceInputPath('   ', { platform: 'linux' }).reason, 'empty');
  assert.equal(decodeWorkspaceInputPath(123, { platform: 'linux' }).reason, 'invalid_type');
});

test('2. 折叠比较、checkoutKey/repoKey 与跨平台大小写规则', () => {
  assert.equal(
    foldPathForCompare('W:/Dev/Repo/', { platform: 'win32' }),
    foldPathForCompare('w:\\dev\\repo', { platform: 'win32' }),
  );
  assert.notEqual(
    foldPathForCompare('/srv/Repo', { platform: 'linux' }),
    foldPathForCompare('/srv/repo', { platform: 'linux' }),
  );
  assert.equal(computeCheckoutKey('W:\\dev\\repo', { isGit: false, platform: 'win32' }), 'dir:w:\\dev\\repo');
  assert.equal(computeCheckoutKey('W:\\dev\\repo\\', { isGit: true, platform: 'win32' }), 'git:w:\\dev\\repo');
  assert.equal(computeRepoKey('W:\\dev\\repo\\.git', { platform: 'win32' }), 'git-common:w:\\dev\\repo\\.git');
  assert.equal(computeRepoKey('', { platform: 'win32' }), null);
});

test('3. 祖先/重叠判定、双坐标换算与 gitState=unknown 兜底互斥', () => {
  assert.equal(isSameOrAncestorPath('W:\\repo', 'W:\\repo\\packages\\a', { platform: 'win32' }), true);
  assert.equal(isSameOrAncestorPath('W:\\repo', 'W:\\repo-other', { platform: 'win32' }), false);
  assert.equal(pathsOverlap('/srv/repo/sub', '/srv/repo', { platform: 'linux' }), true);
  assert.equal(pathsOverlap('/srv/repo-a', '/srv/repo-b', { platform: 'linux' }), false);

  assert.equal(computeCwdRel('W:\\repo', 'W:\\repo', { platform: 'win32' }), '');
  assert.equal(computeCwdRel('W:\\repo', 'W:\\repo\\apps\\web', { platform: 'win32' }), 'apps/web');
  assert.equal(computeCwdRel('W:\\repo', 'W:\\other', { platform: 'win32' }), null);

  assert.equal(toCheckoutRelPath('src/index.mjs', 'apps/web'), 'apps/web/src/index.mjs');
  assert.equal(toCheckoutRelPath('', 'apps/web'), 'apps/web');
  assert.equal(toCwdRelPath('apps/web/src/index.mjs', 'apps/web', { platform: 'linux' }), 'src/index.mjs');
  assert.equal(toCwdRelPath('APPS/WEB/src/index.mjs', 'apps/web', { platform: 'win32' }), 'src/index.mjs');
  assert.equal(toCwdRelPath('packages/core/a.mjs', 'apps/web', { platform: 'linux' }), null);

  assert.equal(
    hasCheckoutOverlap(
      { checkoutKey: 'git:w:\\repo', gitState: 'git', checkoutRoot: 'W:\\repo' },
      { checkoutKey: 'GIT:W:\\REPO', gitState: 'git', checkoutRoot: 'W:\\repo\\sub' },
      { platform: 'win32' },
    ),
    true,
  );
  assert.equal(
    hasCheckoutOverlap(
      { checkoutKey: 'dir:w:\\repo\\sub', gitState: 'unknown', checkoutRoot: 'W:\\repo\\sub' },
      { checkoutKey: 'git:w:\\repo', gitState: 'git', checkoutRoot: 'W:\\repo' },
      { platform: 'win32' },
    ),
    true,
  );
  assert.equal(
    hasCheckoutOverlap(
      { checkoutKey: 'dir:w:\\repo-a', gitState: 'none', checkoutRoot: 'W:\\repo-a' },
      { checkoutKey: 'dir:w:\\repo-b', gitState: 'none', checkoutRoot: 'W:\\repo-b' },
      { platform: 'win32' },
    ),
    false,
  );
});

test('4. 展示名、projectId 词干派生与不冲突分配', () => {
  assert.equal(workspaceDisplayName('W:\\dev\\my-app\\', { platform: 'win32' }), 'my-app');
  assert.equal(workspaceDisplayName('C:\\', { platform: 'win32' }), 'C:');
  assert.equal(workspaceDisplayName('/', { platform: 'linux' }), '/');
  assert.equal(deriveProjectIdSlug('C:\\', { platform: 'win32' }), 'drive-c');
  assert.equal(deriveProjectIdSlug('W:\\dev\\My Repo:1', { platform: 'win32' }), 'My-Repo-1');
  assert.ok(deriveProjectIdSlug(`W:\\dev\\${'a'.repeat(80)}`, { platform: 'win32' }).length <= 48);

  const used = new Set(['demo', 'demo-2']);
  assert.equal(allocateUniqueProjectId('demo', used), 'demo-3');
  assert.equal(allocateUniqueProjectId('Demo', used), 'Demo-3');
  assert.equal(allocateUniqueProjectId('fresh', used), 'fresh');
});
