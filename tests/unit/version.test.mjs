// tests/unit/version.test.mjs — scripts/version.mjs 单元测试（全隔离临时目录，零污染真仓）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SEMVER_RE,
  bumpVersion,
  checkVersionSync,
  classifyCommit,
  compareSemver,
  computeNextVersion,
  planBumpFromCommits,
  planVersion,
  runCli,
  syncVersions,
} from '../../scripts/version.mjs';
import { buildAll } from '../../scripts/build.mjs';
import { assembleRelease } from '../../scripts/release.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'version.mjs');

function makeTempDir(prefix = 'ovsr-ver-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeManagedRepo(root, {
  pkgVersion = '1.0.0',
  primitivesVersion = pkgVersion,
  pluginVersion = pkgVersion,
  description = `v${pkgVersion} 测试插件描述正文。`,
  eol = '\n',
  quote = "'",
  indent = '  ',
  extraDeps = {},
} = {}) {
  const pkgPath = path.join(root, 'package.json');
  const primPath = path.join(root, 'src', 'shared', 'primitives.mjs');
  const pluginPath = path.join(root, 'plugin', 'plugin.json');
  fs.mkdirSync(path.dirname(primPath), { recursive: true });
  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });

  const pkg = {
    name: 'tmp-overseer',
    version: pkgVersion,
    type: 'module',
    dependencies: extraDeps,
  };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, indent).replace(/\n/g, eol)}${eol}`, 'utf8');
  fs.writeFileSync(
    primPath,
    `// 共享原语${eol}export const OVERSEER_VERSION = ${quote}${primitivesVersion}${quote};${eol}export const KEEP = 1;${eol}`,
    'utf8',
  );
  const plugin = {
    name: 'agy-overseer',
    description,
    version: pluginVersion,
  };
  fs.writeFileSync(pluginPath, `${JSON.stringify(plugin, null, indent).replace(/\n/g, eol)}${eol}`, 'utf8');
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

test('1. 严格 SemVer 2.0.0 校验、BigInt 比较反对称性与递进规则（拒前导零/空段/+build）', () => {
  for (const ok of ['0.0.1', '2.6.0', '10.20.30', '2.7.0-0', '2.7.0-0a', '2.7.0-alpha.1', '2.7.0-rc.1.2']) {
    assert.equal(SEMVER_RE.test(ok), true, `应接受 ${ok}`);
  }
  for (const bad of [
    '',
    'v2.6.0',
    '2.6',
    '01.0.0',
    '2.06.0',
    '2.6.0-01',
    '2.6.0-.',
    '2.6.0-a..b',
    '2.6.0-',
    '2.6.0+build.1',
    '2.6.0-alpha+001',
    '2.6.x',
    ' 2.6.0\nextra',
    '2.6.0 ',
  ]) {
    assert.equal(SEMVER_RE.test(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
  }

  assert.equal(compareSemver('2.6.0', '2.7.0'), -1);
  assert.equal(compareSemver('2.7.0-alpha.1', '2.7.0-alpha.2'), -1);
  assert.equal(compareSemver('2.7.0-alpha.1', '2.7.0-beta.1'), -1);
  assert.equal(compareSemver('2.7.0-rc.1', '2.7.0'), -1);
  assert.equal(compareSemver('2.7.0-9007199254740993', '2.7.0-9007199254740994'), -1);
  assert.equal(compareSemver('2.7.0-9007199254740994', '2.7.0-9007199254740993'), 1);
  assert.equal(compareSemver('2.6.0', '2.6.0'), 0);

  assert.equal(computeNextVersion('2.6.0', 'none'), '2.6.0');
  assert.equal(computeNextVersion('2.6.0', 'patch'), '2.6.1');
  assert.equal(computeNextVersion('2.6.0', 'minor'), '2.7.0');
  assert.equal(computeNextVersion('2.6.0', 'major'), '3.0.0');
  assert.equal(computeNextVersion('2.7.0-rc.1', 'patch'), '2.7.0');
  assert.equal(computeNextVersion('2.7.0-rc.1', 'minor'), '2.7.0');
  assert.equal(computeNextVersion('2.7.0-rc.1', 'major'), '3.0.0');
});

test('2. Conventional Commits 分类与推算（major / minor / patch / none）', () => {
  assert.equal(classifyCommit({ subject: 'feat: 新增功能' }).category, 'feat');
  assert.equal(classifyCommit({ subject: 'Feat(overseer): 大小写兼容' }).category, 'feat');
  assert.equal(classifyCommit({ subject: 'feat!: 不兼容变更' }).category, 'breaking');
  assert.equal(classifyCommit({ subject: 'fix(api)!: 移除旧字段' }).category, 'breaking');
  assert.equal(classifyCommit({ subject: 'refactor: 调整结构', body: '说明\nBREAKING CHANGE: 移除旧入口' }).category, 'breaking');
  assert.equal(classifyCommit({ subject: 'chore: 更新配置', body: 'BREAKING-CHANGE: 字段重命名' }).category, 'breaking');
  assert.equal(classifyCommit({ subject: 'fix(ui): 修复闪烁' }).category, 'fix');
  assert.equal(classifyCommit({ subject: 'docs: 补充说明' }).category, 'docs');
  assert.equal(classifyCommit({ subject: 'update readme' }).category, 'other');

  assert.equal(planBumpFromCommits([]).bump, 'none');
  const patchPlan = planBumpFromCommits([
    { hash: '1111111', subject: 'fix: 修复问题', body: '' },
    { hash: '2222222', subject: 'refactor(core): 简化逻辑', body: '' },
    { hash: '3333333', subject: 'docs: 文档修订', body: '' },
  ]);
  assert.equal(patchPlan.bump, 'patch');
  assert.equal(patchPlan.commitCount, 3);
  assert.equal(patchPlan.categories.fix, 1);
  assert.equal(patchPlan.categories.refactor, 1);
  assert.equal(patchPlan.categories.docs, 1);

  const minorPlan = planBumpFromCommits([
    { hash: '1111111', subject: 'fix: 修复', body: '' },
    { hash: '2222222', subject: 'feat(ui): 新视图', body: '' },
  ]);
  assert.equal(minorPlan.bump, 'minor');
  assert.equal(minorPlan.categories.feat, 1);

  const majorPlan = planBumpFromCommits([
    { hash: '1111111', subject: 'feat: 新功能', body: '' },
    { hash: '2222222', subject: 'chore: 清理', body: 'BREAKING-CHANGE: 移除接口' },
  ]);
  assert.equal(majorPlan.bump, 'major');
  assert.equal(majorPlan.categories.breaking, 1);
});

test('3. 真实临时 Git 仓库：0 Tag 冷启、HEAD 校验、Tag 锚定与同名分支消歧', () => {
  const tmp = makeTempDir('ovsr-ver-git-');
  try {
    initGitRepo(tmp);
    writeManagedRepo(tmp, { pkgVersion: '1.0.0' });
    commitAll(tmp, 'chore: 初始化 1.0.0');

    // 实际修改 version 为 1.1.0 的提交
    writeManagedRepo(tmp, { pkgVersion: '1.1.0' });
    const versionBumpHash = commitAll(tmp, 'feat: 发布 1.1.0');

    // 仅修改 dependencies 未修改 version 的提交（模拟 e34e641）
    writeManagedRepo(tmp, { pkgVersion: '1.1.0', extraDeps: { zod: '^3.25.0' } });
    commitAll(tmp, 'fix(deps): 升级依赖版本');

    // 新功能提交
    fs.writeFileSync(path.join(tmp, 'feature.txt'), 'hello\n', 'utf8');
    commitAll(tmp, 'feat(core): 新增自动推算能力');

    // 0 Tag 冷启：跳过仅改依赖提交，锚定 versionBumpHash
    const coldPlan = planVersion(tmp);
    assert.equal(coldPlan.currentVersion, '1.1.0');
    assert.equal(coldPlan.baseSource, 'package-json-history');
    assert.equal(coldPlan.baseRef, versionBumpHash);
    assert.equal(coldPlan.commitCount, 2);
    assert.equal(coldPlan.bump, 'minor');
    assert.equal(coldPlan.nextVersion, '1.2.0');
    assert.ok(coldPlan.notes.some((n) => n.includes('git tag -a v1.1.0')));

    // 0 Tag 下工作区手工改回旧版本时，HEAD 校验应立即 fail-fast
    writeManagedRepo(tmp, { pkgVersion: '1.0.0', extraDeps: { zod: '^3.25.0' } });
    assert.throws(() => planVersion(tmp), /HEAD:package\.json/);
    writeManagedRepo(tmp, { pkgVersion: '1.1.0', extraDeps: { zod: '^3.25.0' } });

    // 非严格 SemVer Tag（如前导零或非数字）应被忽略
    git(tmp, ['tag', 'v-not-semver']);
    git(tmp, ['tag', 'v1.1.0-01']);
    assert.equal(planVersion(tmp).baseSource, 'package-json-history');

    // Tag 高于 package.json 且无新提交：plan 与 bump 统一返回 none + currentVersion
    git(tmp, ['tag', '-a', 'v1.1.0', versionBumpHash, '-m', 'release: v1.1.0']);
    git(tmp, ['tag', 'v1.1.1-rc.1']);
    const preTagPlan = planVersion(tmp);
    assert.equal(preTagPlan.baseSource, 'tag');
    assert.equal(preTagPlan.baseRef, 'v1.1.1-rc.1');
    assert.equal(preTagPlan.commitCount, 0);
    assert.equal(preTagPlan.bump, 'none');
    assert.equal(preTagPlan.nextVersion, '1.1.0');

    // 同名分支与 Tag 共存时不产生歧义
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. checkVersionSync / syncVersions：不误吞 v 开头正文、两阶段原子写盘与语义幂等', () => {
  const tmp = makeTempDir('ovsr-ver-sync-');
  try {
    const { pkgPath, primPath, pluginPath } = writeManagedRepo(tmp, {
      pkgVersion: '2.6.0',
      primitivesVersion: '2.5.0',
      pluginVersion: '2.5.1',
      description: 'view authorized projects cleanly.',
      eol: '\r\n',
      quote: "'",
      indent: '    ',
    });

    const bad = checkVersionSync(tmp);
    assert.equal(bad.ok, false);
    assert.equal(bad.errors.length, 3);
    assert.equal(bad.files.pluginJson.descriptionPrefix, null);

    // dry-run 不写入文件
    const beforePrim = fs.readFileSync(primPath, 'utf8');
    const beforePlugin = fs.readFileSync(pluginPath, 'utf8');
    const dryRes = syncVersions(tmp, { dryRun: true });
    assert.deepEqual(dryRes.updatedFiles, ['src/shared/primitives.mjs', 'plugin/plugin.json']);
    assert.equal(fs.readFileSync(primPath, 'utf8'), beforePrim);
    assert.equal(fs.readFileSync(pluginPath, 'utf8'), beforePlugin);

    // 实际同步：保留 "view " 正文首词、CRLF、4 空格缩进与单引号
    const syncRes = syncVersions(tmp);
    assert.deepEqual(syncRes.updatedFiles, ['src/shared/primitives.mjs', 'plugin/plugin.json']);
    const afterPrim = fs.readFileSync(primPath, 'utf8');
    const afterPlugin = fs.readFileSync(pluginPath, 'utf8');
    assert.ok(afterPrim.includes("export const OVERSEER_VERSION = '2.6.0';"));
    assert.equal(afterPrim.includes('node:'), false);
    assert.ok(afterPrim.includes('\r\n'));
    assert.ok(afterPlugin.includes('\r\n    "version": "2.6.0"'));
    assert.ok(afterPlugin.includes('"description": "v2.6.0 view authorized projects cleanly."'));
    assert.equal(checkVersionSync(tmp).ok, true);

    // 即使 JSON 带非常规空白，只要字段语义相等，sync 必须跳过不重写
    const customRawPlugin = `{ "name": "agy-overseer",   "version": "2.6.0",  "description": "v2.6.0 view authorized projects cleanly." }`;
    fs.writeFileSync(pluginPath, customRawPlugin, 'utf8');
    const noopSync = syncVersions(tmp);
    assert.deepEqual(noopSync.updatedFiles, []);
    assert.equal(fs.readFileSync(pluginPath, 'utf8'), customRawPlugin);

    // 两阶段原子校验：后序 plugin.json 损坏时，绝不能先写坏 primitives.mjs
    fs.writeFileSync(pluginPath, '{ broken json', 'utf8');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'tmp', version: '2.7.0' }, null, 2), 'utf8');
    assert.throws(() => syncVersions(tmp), /JSON 解析失败/);
    assert.ok(fs.readFileSync(primPath, 'utf8').includes("'2.6.0'"), '失败时不得留下半更新状态');

    // +build 非法版本拒绝
    fs.writeFileSync(pluginPath, JSON.stringify({ name: 'agy-overseer', version: '2.6.0', description: 'view only' }, null, 2), 'utf8');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'tmp', version: '2.6.0+build.9' }, null, 2), 'utf8');
    const buildMetaCheck = checkVersionSync(tmp);
    assert.equal(buildMetaCheck.ok, false);
    assert.ok(buildMetaCheck.errors.some((e) => e.includes('SemVer')));
    assert.ok(buildMetaCheck.errors.some((e) => e.includes('description')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. bumpVersion：防静默降级、两阶段写盘、none/auto/显式与禁自动 commit/tag', () => {
  const tmp = makeTempDir('ovsr-ver-bump-');
  try {
    initGitRepo(tmp);
    const { pkgPath, primPath, pluginPath } = writeManagedRepo(tmp, { pkgVersion: '2.6.0' });
    const initHash = commitAll(tmp, 'chore: 初始基线');
    git(tmp, ['tag', 'v2.6.0', initHash]);

    // 0 新提交：auto 返回 none 且不修改文件
    const noneRes = bumpVersion(tmp, 'auto');
    assert.equal(noneRes.bump, 'none');
    assert.equal(noneRes.changed, false);
    assert.equal(noneRes.nextVersion, '2.6.0');

    // 添加 feat 提交
    fs.writeFileSync(path.join(tmp, 'new.txt'), 'feat\n', 'utf8');
    const featHash = commitAll(tmp, 'feat: 新增特性');

    // dry-run 不写入
    const dryAuto = bumpVersion(tmp, 'auto', { dryRun: true });
    assert.equal(dryAuto.nextVersion, '2.7.0');
    assert.deepEqual(dryAuto.updatedFiles, ['package.json', 'src/shared/primitives.mjs', 'plugin/plugin.json']);
    assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '2.6.0');

    // 真实 bump auto -> 2.7.0，且 HEAD 与 Tag 不变
    const autoRes = bumpVersion(tmp, 'auto');
    assert.equal(autoRes.changed, true);
    assert.equal(autoRes.nextVersion, '2.7.0');
    assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '2.7.0');
    assert.ok(fs.readFileSync(primPath, 'utf8').includes("export const OVERSEER_VERSION = '2.7.0';"));
    assert.equal(JSON.parse(fs.readFileSync(pluginPath, 'utf8')).version, '2.7.0');
    assert.equal(git(tmp, ['rev-parse', 'HEAD']), featHash);
    assert.equal(git(tmp, ['tag', '-l']), 'v2.6.0');

    // Tag 仍停在 v2.6.0 而 package.json 已是 2.7.0/3.0.0-rc.1 时，再次 auto 必须拒绝防静默降级
    const preRes = bumpVersion(tmp, '3.0.0-rc.1');
    assert.equal(preRes.bump, 'explicit');
    assert.equal(preRes.nextVersion, '3.0.0-rc.1');
    assert.throws(() => bumpVersion(tmp, 'auto'), /拒绝自动推算|不一致/);
    assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '3.0.0-rc.1');

    // 两阶段原子校验：后序 primitives.mjs 缺失声明时，package.json 不得被先改写
    fs.writeFileSync(primPath, '// missing export\n', 'utf8');
    assert.throws(() => bumpVersion(tmp, 'patch'), /OVERSEER_VERSION/);
    assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '3.0.0-rc.1');

    assert.throws(() => bumpVersion(tmp, '3.0.0+build.1'), /无效的 bump 参数/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. buildAll / assembleRelease 版本失配 fail-fast 且不自动改写文件', async () => {
  const tmp = makeTempDir('ovsr-ver-gate-');
  try {
    const { primPath } = writeManagedRepo(tmp, {
      pkgVersion: '2.6.0',
      primitivesVersion: '2.5.0',
    });
    await assert.rejects(() => buildAll({ repoRoot: tmp }), /版本一致性校验失败/);
    await assert.rejects(() => assembleRelease({ repoRoot: tmp, outDir: path.join(tmp, 'out') }), /版本一致性校验失败/);
    assert.ok(fs.readFileSync(primPath, 'utf8').includes("'2.5.0'"), '门禁不得自动改写文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. CLI 隔离全覆盖（check 失配退出非 0、plan --json、-- 分隔符、非法参数拒绝）与入口冒烟', () => {
  const tmp = makeTempDir('ovsr-ver-cli-');
  try {
    initGitRepo(tmp);
    writeManagedRepo(tmp, { pkgVersion: '2.0.0' });
    const h0 = commitAll(tmp, 'chore: init 2.0.0');
    git(tmp, ['tag', 'v2.0.0', h0]);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'a\n', 'utf8');
    commitAll(tmp, 'fix: bug');

    // check 正常退出 0
    const out1 = makeBufferStream();
    const err1 = makeBufferStream();
    assert.equal(runCli(['check'], { repoRoot: tmp, stdout: out1, stderr: err1 }), 0);
    assert.match(out1.text(), /校验通过：2\.0\.0/);

    // plan --json 正常退出 0
    const out2 = makeBufferStream();
    const err2 = makeBufferStream();
    assert.equal(runCli(['plan', '--json'], { repoRoot: tmp, stdout: out2, stderr: err2 }), 0);
    const parsed = JSON.parse(out2.text());
    assert.equal(parsed.baseSource, 'tag');
    assert.equal(parsed.baseRef, 'v2.0.0');
    assert.equal(parsed.bump, 'patch');
    assert.equal(parsed.nextVersion, '2.0.1');

    // 支持标准 -- 分隔符（dry-run 不落盘）
    const out3 = makeBufferStream();
    const err3 = makeBufferStream();
    assert.equal(runCli(['bump', '--dry-run', '--', 'minor'], { repoRoot: tmp, stdout: out3, stderr: err3 }), 0);
    assert.match(out3.text(), /2\.0\.0 -> 2\.1\.0/);

    // check 失配退出 1 并输出错误到 stderr
    writeManagedRepo(tmp, { pkgVersion: '2.0.0', primitivesVersion: '1.9.9' });
    const out4 = makeBufferStream();
    const err4 = makeBufferStream();
    assert.equal(runCli(['check'], { repoRoot: tmp, stdout: out4, stderr: err4 }), 1);
    assert.match(err4.text(), /校验失败/);

    // 非法 bump 目标抛错
    assert.throws(() => runCli(['bump', '1.0.0+build'], { repoRoot: tmp, stdout: out4, stderr: err4 }), /无效的 bump 参数/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 子进程入口只读冒烟（不耦合真仓 Git 提交状态，也不触发真仓写路径）
  const helpRes = spawnSync(process.execPath, [VERSION_SCRIPT, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /用法：node scripts\/version\.mjs/);

  const okCheck = spawnSync(process.execPath, [VERSION_SCRIPT, 'check'], { encoding: 'utf8', windowsHide: true });
  assert.equal(okCheck.status, 0, okCheck.stderr);
});
