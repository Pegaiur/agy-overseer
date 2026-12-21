// tests/architecture/test-hygiene.test.mjs — 平衡的测试卫生硬门禁（仅对尚未迁移的存量旧文件设窄白名单）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '../support/env.mjs';
import { extractModuleSpecifiers, stripComments } from '../support/source-scan.mjs';

const LEGACY_UNIT_HEAVY_IMPORTS = new Set([
  'tests/unit/live-script.test.mjs',
  'tests/unit/mcp-server.test.mjs',
  'tests/unit/process-tree.test.mjs',
]);

const LEGACY_PREFIXED_FILES = new Set([
  'tests/unit/v4-drivers.test.mjs',
]);

const LEGACY_OVERSIZED_FILES = new Set([
  'tests/unit/codex-exe.test.mjs',
  'tests/unit/wait.test.mjs',
  'tests/unit/sidecar-ipc.test.mjs',
  'tests/unit/workers-config.test.mjs',
  'tests/unit/live-script.test.mjs',
  'tests/unit/process-tree.test.mjs',
  'tests/unit/ui-board.test.mjs',
  'tests/unit/source-context.test.mjs',
  'tests/unit/v4-drivers.test.mjs',
  'tests/unit/mcp-server.test.mjs',
  'tests/unit/agy-acp.test.mjs',
  'tests/unit/codex-gpt.test.mjs',
  'tests/integration/wait-orchestrator.test.mjs',
  'tests/integration/sidecar-service.test.mjs',
  'tests/integration/service.test.mjs',
  'tests/integration/sidecar-lifecycle.test.mjs',
]);

const MAX_NEW_TEST_LINES = 800;

function toPosixRel(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

function walkFiles(dirPath, predicate = () => true) {
  if (!fs.existsSync(dirPath)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, predicate));
    else if (predicate(full)) out.push(full);
  }
  return out.sort();
}

function extractImportSpecs(source) {
  return extractModuleSpecifiers(source).map((item) => item.spec);
}

function splitCommandArgs(cmd) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of String(cmd).matchAll(re)) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function collectOfflineTestLiveViolations(cmd) {
  const tokens = splitCommandArgs(cmd);
  const testFlagIdx = tokens.indexOf('--test');
  const patterns = (testFlagIdx === -1 ? tokens : tokens.slice(testFlagIdx + 1))
    .filter((tok) => tok && !tok.startsWith('-'));
  const liveHits = [];
  let matchedCount = 0;
  for (const pattern of patterns) {
    const normalizedPattern = pattern.replace(/\\/g, '/');
    if (/(?:^|\/)tests\/live(?:\/|$)/.test(normalizedPattern)) {
      liveHits.push(`pattern:${normalizedPattern}`);
    }
    const expanded = fs.globSync(pattern, { cwd: REPO_ROOT }).map((p) => p.replace(/\\/g, '/'));
    matchedCount += expanded.length;
    for (const rel of expanded) {
      if (/^tests\/live(?:\/|$)/.test(rel)) {
        liveHits.push(rel);
      }
    }
  }
  return { patterns, matchedCount, liveHits: [...new Set(liveHits)] };
}

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

test('1. tests/unit/ 禁导入 node:child_process、scripts/build.mjs 与 scripts/release.mjs（窄白名单外严格拦阻）', () => {
  const unitFiles = walkFiles(path.join(REPO_ROOT, 'tests', 'unit'), (f) => f.endsWith('.test.mjs'));
  for (const file of unitFiles) {
    const rel = toPosixRel(file);
    const specs = extractImportSpecs(fs.readFileSync(file, 'utf8'));
    const heavy = specs.filter(
      (s) => s === 'node:child_process' || /(?:^|\/)scripts\/(?:build|release)\.mjs$/.test(s),
    );
    if (LEGACY_UNIT_HEAVY_IMPORTS.has(rel)) continue;
    assert.deepEqual(
      heavy,
      [],
      `${rel} 属于纯单测目录，严禁导入重型依赖：${heavy.join(', ')}`,
    );
  }
  for (const whitelisted of LEGACY_UNIT_HEAVY_IMPORTS) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, whitelisted)), true, `存量重型白名单项已不存在，请清理：${whitelisted}`);
  }
});

test('2. 依赖单向性：tests/support/ 禁反向导入测试文件；src/、plugin/、scripts/build.mjs 禁导入 tests/', () => {
  const supportFiles = walkFiles(path.join(REPO_ROOT, 'tests', 'support'), (f) => f.endsWith('.mjs'));
  for (const file of supportFiles) {
    const rel = toPosixRel(file);
    for (const spec of extractImportSpecs(fs.readFileSync(file, 'utf8'))) {
      assert.equal(
        /\.test\.mjs$/.test(spec) || /(?:^|\/)tests\/(?:architecture|unit|integration|system|live)\//.test(spec),
        false,
        `${rel} 严禁反向导入测试文件：${spec}`,
      );
    }
  }

  const prodFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'src'), (f) => f.endsWith('.mjs')),
    ...walkFiles(path.join(REPO_ROOT, 'plugin'), (f) => f.endsWith('.mjs')),
    path.join(REPO_ROOT, 'scripts', 'build.mjs'),
  ];
  for (const file of prodFiles) {
    const rel = toPosixRel(file);
    for (const spec of extractImportSpecs(fs.readFileSync(file, 'utf8'))) {
      assert.equal(
        /(?:^|\/|\.\.\/)tests\//.test(spec),
        false,
        `生产文件 ${rel} 严禁导入 tests/：${spec}`,
      );
    }
  }
});

test('3. package.json 离线测试命令严禁包含 tests/live/（按真实 glob 展开校验）', () => {
  // 自检：确保花括号 glob 混入 live 目录会被拦截
  const probe = collectOfflineTestLiveViolations('node --test "tests/{architecture,unit,integration,system,live}/**/*.test.mjs"');
  assert.ok(probe.liveHits.some((p) => /^tests\/live\//.test(p)), '离线门禁必须拦截展开命中 tests/live/ 的 glob');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const scriptName of ['test', 'test:integration', 'test:system', 'test:all', 'test:portable']) {
    const cmd = pkg.scripts?.[scriptName];
    assert.equal(typeof cmd, 'string', `package.json 缺少脚本 ${scriptName}`);
    const check = collectOfflineTestLiveViolations(cmd);
    assert.ok(check.matchedCount > 0, `离线脚本 ${scriptName} 未匹配到任何测试文件`);
    assert.deepEqual(
      check.liveHits,
      [],
      `离线脚本 ${scriptName} 严禁包含或展开命中 tests/live/：${check.liveHits.join(', ')}`,
    );
  }
});

test('4. 禁新建 v4-*/m1-*/m2-* 前缀测试文件（窄白名单仅豁免存量未迁完旧文件）', () => {
  const allTests = walkFiles(path.join(REPO_ROOT, 'tests'), (f) => f.endsWith('.test.mjs'));
  for (const file of allTests) {
    const rel = toPosixRel(file);
    const base = path.basename(file);
    if (/^(?:v4|m1|m2)-/.test(base) && !LEGACY_PREFIXED_FILES.has(rel)) {
      assert.fail(`严禁新建历史前缀测试文件（请按模块域命名）：${rel}`);
    }
  }
  for (const whitelisted of LEGACY_PREFIXED_FILES) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, whitelisted)), true, `存量前缀白名单项已不存在，请清理：${whitelisted}`);
  }
});

test('5. 新测试文件宽松硬上限 800 行（窄白名单仅豁免存量超大旧文件）', () => {
  const allTests = walkFiles(path.join(REPO_ROOT, 'tests'), (f) => f.endsWith('.test.mjs'));
  for (const file of allTests) {
    const rel = toPosixRel(file);
    const lines = countLines(file);
    if (lines > MAX_NEW_TEST_LINES && !LEGACY_OVERSIZED_FILES.has(rel)) {
      assert.fail(`${rel} 共 ${lines} 行，超过新测试文件 ${MAX_NEW_TEST_LINES} 行上限，请按职责拆分`);
    }
  }
  for (const whitelisted of LEGACY_OVERSIZED_FILES) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, whitelisted)), true, `存量超大白名单项已不存在，请清理：${whitelisted}`);
  }
});

test('6. tests/integration/case/ 禁直接导入 createDriverRegistry（统一经 tests/support/harness 或 fakes/driver 入口）', () => {
  const caseFiles = walkFiles(path.join(REPO_ROOT, 'tests', 'integration', 'case'), (f) => f.endsWith('.mjs'));
  for (const file of caseFiles) {
    const rel = toPosixRel(file);
    const source = fs.readFileSync(file, 'utf8');
    const registrySpecs = extractImportSpecs(source).filter(
      (s) => /(?:^|\/)adapters\/driver-registry\.mjs$/.test(s),
    );
    assert.deepEqual(
      registrySpecs,
      [],
      `${rel} 严禁直接导入 driver-registry.mjs，请改用 tests/support/harness/engine.mjs 或 tests/support/fakes/driver.mjs`,
    );
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\r\n]*/g, '');
    assert.equal(
      /\bcreateDriverRegistry\b/.test(stripped),
      false,
      `${rel} 严禁直接引用 createDriverRegistry，请统一经 tests/support/ 入口创建驱动注册表`,
    );
  }
});

test('7. tests/unit/shared/ 与 tests/unit/ui/ 禁导入 node:sqlite / node:http（保障 test:portable 跨平台洁净）', () => {
  const portableFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'tests', 'unit', 'shared'), (f) => f.endsWith('.mjs')),
    ...walkFiles(path.join(REPO_ROOT, 'tests', 'unit', 'ui'), (f) => f.endsWith('.mjs')),
  ];
  assert.ok(portableFiles.length > 0, '未找到任何跨平台单测文件');
  for (const file of portableFiles) {
    const rel = toPosixRel(file);
    const source = fs.readFileSync(file, 'utf8');
    const forbidden = extractImportSpecs(source).filter((s) => s === 'node:sqlite' || s === 'node:http');
    assert.deepEqual(
      forbidden,
      [],
      `${rel} 属于 test:portable 跨平台目录，严禁导入：${forbidden.join(', ')}`,
    );
    assert.equal(
      /\bgetBuiltinModule\s*\(\s*['"]node:(?:sqlite|http)['"]/.test(stripComments(source)),
      false,
      `${rel} 严禁通过 getBuiltinModule 读取 node:sqlite 或 node:http`,
    );
  }
});
