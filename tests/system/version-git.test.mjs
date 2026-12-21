// tests/system/version-git.test.mjs — scripts/version.mjs 真实临时 Git、buildAll/assembleRelease fail-fast 门禁与 CLI 冒烟。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildAll } from '../../scripts/build.mjs';
import { assembleRelease } from '../../scripts/release.mjs';
import { bumpVersion, planVersion, runCli } from '../../scripts/version.mjs';
import { REPO_ROOT, withTempDir } from '../support/env.mjs';

const VERSION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'version.mjs');

function writeManagedRepo(root, {
  pkgVersion = '1.0.0',
  primitivesVersion = pkgVersion,
  pluginVersion = pkgVersion,
  description = `v${pkgVersion} 测试插件描述正文。`,
  extraDeps = {},
} = {}) {
  const pkgPath = path.join(root, 'package.json');
  const primPath = path.join(root, 'src', 'shared', 'primitives.mjs');
  const pluginPath = path.join(root, 'plugin', 'plugin.json');
  fs.mkdirSync(path.dirname(primPath), { recursive: true });
  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });

  fs.writeFileSync(
    pkgPath,
    `${JSON.stringify({ name: 'tmp-overseer', version: pkgVersion, type: 'module', dependencies: extraDeps }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    primPath,
    `// 共享原语\nexport const OVERSEER_VERSION = '${primitivesVersion}';\nexport const KEEP = 1;\n`,
    'utf8',
  );
  fs.writeFileSync(
    pluginPath,
    `${JSON.stringify({ name: 'agy-overseer', description, version: pluginVersion }, null, 2)}\n`,
    'utf8',
  );
  return { pkgPath, primPath, pluginPath };
}

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} 失败：${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initGitRepo(cwd) {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Test User']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
}

function commitAll(cwd, message) {
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function makeBufferStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    text() {
      return buf;
    },
  };
}

test('真实临时 Git 仓库：0 Tag 冷启、HEAD 校验、Tag 锚定与同名分支消歧', (t) => {
  const tmp = withTempDir(t, 'ovsr-ver-git-');
  initGitRepo(tmp);
  writeManagedRepo(tmp, { pkgVersion: '1.0.0' });
  commitAll(tmp, 'chore: 初始化 1.0.0');

  writeManagedRepo(tmp, { pkgVersion: '1.1.0' });
  const versionBumpHash = commitAll(tmp, 'feat: 发布 1.1.0');

  // 仅修改 dependencies 未改 version
  writeManagedRepo(tmp, { pkgVersion: '1.1.0', extraDeps: { zod: '^3.25.0' } });
  commitAll(tmp, 'fix(deps): 升级依赖版本');

  fs.writeFileSync(path.join(tmp, 'feature.txt'), 'hello\n', 'utf8');
  commitAll(tmp, 'feat(core): 新增自动推算能力');

  const coldPlan = planVersion(tmp);
  assert.equal(coldPlan.currentVersion, '1.1.0');
  assert.equal(coldPlan.baseSource, 'package-json-history');
  assert.equal(coldPlan.baseRef, versionBumpHash);
  assert.equal(coldPlan.commitCount, 2);
  assert.equal(coldPlan.bump, 'minor');
  assert.equal(coldPlan.nextVersion, '1.2.0');
  assert.ok(coldPlan.notes.some((n) => n.includes('git tag -a v1.1.0')));

  // 0 Tag 下工作区手工改回旧版本时 fail-fast
  writeManagedRepo(tmp, { pkgVersion: '1.0.0', extraDeps: { zod: '^3.25.0' } });
  assert.throws(() => planVersion(tmp), /HEAD:package\.json/);
  writeManagedRepo(tmp, { pkgVersion: '1.1.0', extraDeps: { zod: '^3.25.0' } });

  // 非严格 SemVer Tag 忽略
  git(tmp, ['tag', 'v-not-semver']);
  git(tmp, ['tag', 'v1.1.0-01']);
  assert.equal(planVersion(tmp).baseSource, 'package-json-history');

  // Tag 高于 package.json 且无新提交
  git(tmp, ['tag', '-a', 'v1.1.0', versionBumpHash, '-m', 'release: v1.1.0']);
  git(tmp, ['tag', 'v1.1.1-rc.1']);
  const preTagPlan = planVersion(tmp);
  assert.equal(preTagPlan.baseSource, 'tag');
  assert.equal(preTagPlan.baseRef, 'v1.1.1-rc.1');
  assert.equal(preTagPlan.commitCount, 0);
  assert.equal(preTagPlan.bump, 'none');
  assert.equal(preTagPlan.nextVersion, '1.1.0');

  // 同名分支与 Tag 共存无歧义
  writeManagedRepo(tmp, { pkgVersion: '1.2.0', extraDeps: { zod: '^3.25.0' } });
  commitAll(tmp, 'chore: 准备 1.2.0');
  git(tmp, ['tag', '-a', 'v1.2.0', '-m', 'release: v1.2.0']);
  git(tmp, ['branch', 'v1.2.0']);

  fs.writeFileSync(path.join(tmp, 'bugfix.txt'), 'fixed\n', 'utf8');
  commitAll(tmp, 'fix: 修复边界问题');
  const afterTagPlan = planVersion(tmp);
  assert.equal(afterTagPlan.baseSource, 'tag');
  assert.equal(afterTagPlan.baseRef, 'v1.2.0');
  assert.equal(afterTagPlan.commitCount, 1);
  assert.equal(afterTagPlan.bump, 'patch');
  assert.equal(afterTagPlan.nextVersion, '1.2.1');
});

test('bumpVersion：防静默降级、两阶段写盘、none/auto/显式与禁自动 commit/tag', (t) => {
  const tmp = withTempDir(t, 'ovsr-ver-bump-');
  initGitRepo(tmp);
  const { pkgPath, primPath, pluginPath } = writeManagedRepo(tmp, { pkgVersion: '2.6.0' });
  const initHash = commitAll(tmp, 'chore: 初始基线');
  git(tmp, ['tag', 'v2.6.0', initHash]);

  const noneRes = bumpVersion(tmp, 'auto');
  assert.equal(noneRes.bump, 'none');
  assert.equal(noneRes.changed, false);
  assert.equal(noneRes.nextVersion, '2.6.0');

  fs.writeFileSync(path.join(tmp, 'new.txt'), 'feat\n', 'utf8');
  const featHash = commitAll(tmp, 'feat: 新增特性');

  const dryAuto = bumpVersion(tmp, 'auto', { dryRun: true });
  assert.equal(dryAuto.nextVersion, '2.7.0');
  assert.deepEqual(dryAuto.updatedFiles, ['package.json', 'src/shared/primitives.mjs', 'plugin/plugin.json']);
  assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '2.6.0');

  const autoRes = bumpVersion(tmp, 'auto');
  assert.equal(autoRes.changed, true);
  assert.equal(autoRes.nextVersion, '2.7.0');
  assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '2.7.0');
  assert.ok(fs.readFileSync(primPath, 'utf8').includes("export const OVERSEER_VERSION = '2.7.0';"));
  assert.equal(JSON.parse(fs.readFileSync(pluginPath, 'utf8')).version, '2.7.0');
  assert.equal(git(tmp, ['rev-parse', 'HEAD']), featHash);
  assert.equal(git(tmp, ['tag', '-l']), 'v2.6.0');

  const preRes = bumpVersion(tmp, '3.0.0-rc.1');
  assert.equal(preRes.bump, 'explicit');
  assert.equal(preRes.nextVersion, '3.0.0-rc.1');
  assert.throws(() => bumpVersion(tmp, 'auto'), /拒绝自动推算|不一致/);
  assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '3.0.0-rc.1');

  fs.writeFileSync(primPath, '// missing export\n', 'utf8');
  assert.throws(() => bumpVersion(tmp, 'patch'), /OVERSEER_VERSION/);
  assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '3.0.0-rc.1');
  assert.throws(() => bumpVersion(tmp, '3.0.0+build.1'), /无效的 bump 参数/);
});

test('buildAll / assembleRelease 版本失配 fail-fast 且不自动改写文件', async (t) => {
  const tmp = withTempDir(t, 'ovsr-ver-gate-');
  const { primPath } = writeManagedRepo(tmp, { pkgVersion: '2.6.0', primitivesVersion: '2.5.0' });
  await assert.rejects(() => buildAll({ repoRoot: tmp }), /版本一致性校验失败/);
  await assert.rejects(() => assembleRelease({ repoRoot: tmp, outDir: path.join(tmp, 'out') }), /版本一致性校验失败/);
  assert.ok(fs.readFileSync(primPath, 'utf8').includes("'2.5.0'"));
});

test('CLI Git 全覆盖（plan --json、-- 分隔符、非法参数拒绝）与子进程入口只读冒烟', (t) => {
  const tmp = withTempDir(t, 'ovsr-ver-cli-');
  initGitRepo(tmp);
  writeManagedRepo(tmp, { pkgVersion: '2.0.0' });
  const h0 = commitAll(tmp, 'chore: init 2.0.0');
  git(tmp, ['tag', 'v2.0.0', h0]);
  fs.writeFileSync(path.join(tmp, 'a.txt'), 'a\n', 'utf8');
  commitAll(tmp, 'fix: bug');

  const out2 = makeBufferStream();
  const err2 = makeBufferStream();
  assert.equal(runCli(['plan', '--json'], { repoRoot: tmp, stdout: out2, stderr: err2 }), 0);
  const parsed = JSON.parse(out2.text());
  assert.equal(parsed.baseSource, 'tag');
  assert.equal(parsed.baseRef, 'v2.0.0');
  assert.equal(parsed.bump, 'patch');
  assert.equal(parsed.nextVersion, '2.0.1');

  const out3 = makeBufferStream();
  const err3 = makeBufferStream();
  assert.equal(runCli(['bump', '--dry-run', '--', 'minor'], { repoRoot: tmp, stdout: out3, stderr: err3 }), 0);
  assert.match(out3.text(), /2\.0\.0 -> 2\.1\.0/);

  assert.throws(() => runCli(['bump', '1.0.0+build'], { repoRoot: tmp, stdout: out3, stderr: err3 }), /无效的 bump 参数/);

  const helpRes = spawnSync(process.execPath, [VERSION_SCRIPT, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /用法：node scripts\/version\.mjs/);

  const okCheck = spawnSync(process.execPath, [VERSION_SCRIPT, 'check'], { encoding: 'utf8', windowsHide: true });
  assert.equal(okCheck.status, 0, okCheck.stderr);
});
