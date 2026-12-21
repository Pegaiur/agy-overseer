// tests/unit/scripts/version.test.mjs — scripts/version.mjs 纯逻辑单测（零 Git 子进程、零全量打包）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  SEMVER_RE,
  checkVersionSync,
  classifyCommit,
  compareSemver,
  computeNextVersion,
  planBumpFromCommits,
  runCli,
  syncVersions,
} from '../../../scripts/version.mjs';
import { withTempDir } from '../../support/env.mjs';

function writeManagedRepo(root, {
  pkgVersion = '1.0.0',
  primitivesVersion = pkgVersion,
  pluginVersion = pkgVersion,
  description = `v${pkgVersion} 测试插件描述正文。`,
  eol = '\n',
  quote = "'",
  indent = '  ',
} = {}) {
  const pkgPath = path.join(root, 'package.json');
  const primPath = path.join(root, 'src', 'shared', 'primitives.mjs');
  const pluginPath = path.join(root, 'plugin', 'plugin.json');
  fs.mkdirSync(path.dirname(primPath), { recursive: true });
  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });

  fs.writeFileSync(
    pkgPath,
    `${JSON.stringify({ name: 'tmp-overseer', version: pkgVersion, type: 'module' }, null, indent).replace(/\n/g, eol)}${eol}`,
    'utf8',
  );
  fs.writeFileSync(
    primPath,
    `// 共享原语${eol}export const OVERSEER_VERSION = ${quote}${primitivesVersion}${quote};${eol}export const KEEP = 1;${eol}`,
    'utf8',
  );
  fs.writeFileSync(
    pluginPath,
    `${JSON.stringify({ name: 'agy-overseer', description, version: pluginVersion }, null, indent).replace(/\n/g, eol)}${eol}`,
    'utf8',
  );
  return { pkgPath, primPath, pluginPath };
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
    '', 'v2.6.0', '2.6', '01.0.0', '2.06.0', '2.6.0-01', '2.6.0-.',
    '2.6.0-a..b', '2.6.0-', '2.6.0+build.1', '2.6.0-alpha+001',
    '2.6.x', ' 2.6.0\nextra', '2.6.0 ',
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
  assert.deepEqual(
    [patchPlan.categories.fix, patchPlan.categories.refactor, patchPlan.categories.docs],
    [1, 1, 1],
  );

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

test('3. checkVersionSync / syncVersions：保留格式、两阶段原子写盘、语义幂等与非法版本拒绝', (t) => {
  const tmp = withTempDir(t, 'ovsr-ver-sync-');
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
  assert.deepEqual(syncVersions(tmp, { dryRun: true }).updatedFiles, ['src/shared/primitives.mjs', 'plugin/plugin.json']);
  assert.equal(fs.readFileSync(primPath, 'utf8'), beforePrim);
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), beforePlugin);

  // 实际同步：保留 "view " 正文首词、CRLF、4 空格缩进与单引号
  assert.deepEqual(syncVersions(tmp).updatedFiles, ['src/shared/primitives.mjs', 'plugin/plugin.json']);
  const afterPrim = fs.readFileSync(primPath, 'utf8');
  const afterPlugin = fs.readFileSync(pluginPath, 'utf8');
  assert.ok(afterPrim.includes("export const OVERSEER_VERSION = '2.6.0';"));
  assert.equal(afterPrim.includes('node:'), false);
  assert.ok(afterPrim.includes('\r\n'));
  assert.ok(afterPlugin.includes('\r\n    "version": "2.6.0"'));
  assert.ok(afterPlugin.includes('"description": "v2.6.0 view authorized projects cleanly."'));
  assert.equal(checkVersionSync(tmp).ok, true);

  // runCli check 正常退出 0
  const outOk = makeBufferStream();
  const errOk = makeBufferStream();
  assert.equal(runCli(['check'], { repoRoot: tmp, stdout: outOk, stderr: errOk }), 0);
  assert.match(outOk.text(), /校验通过：2\.6\.0/);

  // 语义相等时跳过重写
  const customRawPlugin = '{ "name": "agy-overseer",   "version": "2.6.0",  "description": "v2.6.0 view authorized projects cleanly." }';
  fs.writeFileSync(pluginPath, customRawPlugin, 'utf8');
  assert.deepEqual(syncVersions(tmp).updatedFiles, []);
  assert.equal(fs.readFileSync(pluginPath, 'utf8'), customRawPlugin);

  // 两阶段原子校验：后序 plugin.json 损坏时不得先写坏 primitives.mjs
  fs.writeFileSync(pluginPath, '{ broken json', 'utf8');
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'tmp', version: '2.7.0' }, null, 2), 'utf8');
  assert.throws(() => syncVersions(tmp), /JSON 解析失败/);
  assert.ok(fs.readFileSync(primPath, 'utf8').includes("'2.6.0'"));

  // +build 非法版本拒绝
  fs.writeFileSync(pluginPath, JSON.stringify({ name: 'agy-overseer', version: '2.6.0', description: 'view only' }, null, 2), 'utf8');
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'tmp', version: '2.6.0+build.9' }, null, 2), 'utf8');
  const buildMetaCheck = checkVersionSync(tmp);
  assert.equal(buildMetaCheck.ok, false);
  assert.ok(buildMetaCheck.errors.some((e) => e.includes('SemVer')));
  assert.ok(buildMetaCheck.errors.some((e) => e.includes('description')));

  const outBad = makeBufferStream();
  const errBad = makeBufferStream();
  assert.equal(runCli(['check'], { repoRoot: tmp, stdout: outBad, stderr: errBad }), 1);
  assert.match(errBad.text(), /校验失败/);
});
