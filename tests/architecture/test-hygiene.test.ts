// tests/architecture/test-hygiene.test.ts — 测试卫生与离线测试命令强排 tests/live/ 守卫（含负向自检）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const OFFLINE_TEST_SCRIPTS = ['test:spec', 'test:portable', 'test', 'test:all'] as const;
const ALLOWED_OFFLINE_PREFIXES = [
  'tests/architecture/',
  'tests/unit/',
  'tests/integration/',
  'tests/system/',
] as const;

const LIVE_PROBE_PATHS = [
  'tests/live/driver.test.ts',
  'tests/live/smoke.test.ts',
  'tests/live/nested/real-driver.test.ts',
  'tests/live/a/b/c.test.ts',
] as const;

function collectTsFiles(dirPath: string, extensions: readonly string[] = ['.ts']): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'runtime') {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      result.push(...collectTsFiles(full, extensions));
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      result.push(full);
    }
  }
  return result.sort();
}

function extractImportSpecifiers(filePath: string, content: string): string[] {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, false, scriptKind);
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        specifiers.push(node.argument.literal.text);
      }
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const firstArg = node.arguments[0];
      if (
        firstArg &&
        ts.isStringLiteralLike(firstArg) &&
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require'))
      ) {
        specifiers.push(firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

function resolvePosixImport(fromFile: string, specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier;
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  return path.relative(REPO_ROOT, resolved).replaceAll('\\', '/');
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(tokenRe)) {
    const raw = match[1] ?? match[2] ?? match[3];
    if (raw !== undefined && raw.length > 0) {
      tokens.push(raw);
    }
  }
  return tokens;
}

/**
 * 严格校验离线测试命令：
 * 1. 必须显式指定至少一个测试目标（禁止无参 `node --test` 递归扫描全仓命中 tests/live/）；
 * 2. 每个目标必须落在 4 个离线目录白名单前缀内、不得含 `..` 回跳；
 * 3. 每个目标通过 glob 校验均不得命中 tests/live/ 下任意路径。
 */
function validateOfflineTestScript(scriptCommand: string): string | null {
  const tokens = tokenizeCommand(scriptCommand);
  const testFlagIdx = tokens.indexOf('--test');
  if (testFlagIdx === -1) {
    return `离线测试脚本必须使用 node --test：${scriptCommand}`;
  }

  const targets: string[] = [];
  for (let i = testFlagIdx + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) continue;
    targets.push(token.replaceAll('\\', '/'));
  }

  if (targets.length === 0) {
    return `离线测试脚本未显式限定目录，默认递归扫描会命中 tests/live/：${scriptCommand}`;
  }

  for (const rawTarget of targets) {
    const normalized = path.posix.normalize(rawTarget).replace(/^\.\//, '');
    if (rawTarget.includes('..') || normalized.startsWith('..')) {
      return `离线测试目标禁止使用 .. 路径回跳：${rawTarget}`;
    }
    if (normalized === 'tests' || normalized === 'tests/' || normalized === '.' || normalized === 'tests/live' || normalized.startsWith('tests/live/')) {
      return `离线测试目标覆盖或指向 tests/live/：${rawTarget}`;
    }
    if (!ALLOWED_OFFLINE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      return `离线测试目标必须显式限定在离线测试目录白名单内：${rawTarget}`;
    }
    for (const probe of LIVE_PROBE_PATHS) {
      if (path.posix.matchesGlob(probe, normalized) || path.posix.matchesGlob(probe, rawTarget)) {
        return `离线测试 glob 命中了 tests/live/：${rawTarget}`;
      }
    }
  }

  return null;
}

test('tests/unit/ 严禁导入 node:child_process、scripts/build.ts 或 scripts/release.ts', () => {
  const unitDir = path.join(REPO_ROOT, 'tests', 'unit');
  const violations: string[] = [];

  for (const filePath of collectTsFiles(unitDir)) {
    const rel = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
    const specs = extractImportSpecifiers(filePath, fs.readFileSync(filePath, 'utf8'));
    for (const spec of specs) {
      const resolved = resolvePosixImport(filePath, spec);
      if (
        spec === 'node:child_process' ||
        spec === 'child_process' ||
        resolved === 'scripts/build.ts' ||
        resolved === 'scripts/release.ts'
      ) {
        violations.push(`${rel} -> ${spec}`);
      }
    }
  }

  assert.deepEqual(violations, [], `tests/unit/ 存在违规依赖：\n- ${violations.join('\n- ')}`);
});

test('tests/support/ 严禁反引测试文件', () => {
  const supportDir = path.join(REPO_ROOT, 'tests', 'support');
  const violations: string[] = [];

  for (const filePath of collectTsFiles(supportDir)) {
    const rel = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
    const specs = extractImportSpecifiers(filePath, fs.readFileSync(filePath, 'utf8'));
    for (const spec of specs) {
      const resolved = resolvePosixImport(filePath, spec);
      if (
        resolved.endsWith('.test.ts') ||
        /^tests\/(?:architecture|unit|integration|system|live)\//.test(resolved)
      ) {
        violations.push(`${rel} -> ${spec} (${resolved})`);
      }
    }
  }

  assert.deepEqual(violations, [], `tests/support/ 存在反引测试：\n- ${violations.join('\n- ')}`);
});

test('生产源码 packages/*/src（含 .tsx）严禁引用 tests/', () => {
  const packagesDir = path.join(REPO_ROOT, 'packages');
  const violations: string[] = [];

  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const filePath of collectTsFiles(path.join(packagesDir, entry.name, 'src'), [
      '.ts',
      '.tsx',
    ])) {
      const rel = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
      const specs = extractImportSpecifiers(filePath, fs.readFileSync(filePath, 'utf8'));
      for (const spec of specs) {
        const resolved = resolvePosixImport(filePath, spec);
        if (resolved.startsWith('tests/')) {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `生产源码严禁引用 tests/：\n- ${violations.join('\n- ')}`);
});

test('package.json 所有离线测试命令强排 tests/live/（含宽泛 glob、无参与裸目录负向自检）', () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  const scripts = pkgJson.scripts ?? {};

  for (const scriptName of OFFLINE_TEST_SCRIPTS) {
    const command = scripts[scriptName];
    assert.ok(typeof command === 'string' && command.length > 0, `缺少脚本：${scriptName}`);
    const error = validateOfflineTestScript(command);
    assert.equal(error, null, `离线脚本 ${scriptName} 违规：${String(error)}`);
  }

  // 负向自检：全部越界写法必须被强排守卫拦截
  const unsafeCommands = [
    'node --test',
    'node --test tests',
    'node --test "tests/"',
    'node --test "**/*.test.ts"',
    'node --test "tests/**/*.test.ts"',
    'node --test "tests/live/driver.test.ts"',
    'node --test "tests/live/**/*.test.ts"',
    'node --test "tests/unit/../live/driver.test.ts"',
  ];
  for (const badCmd of unsafeCommands) {
    assert.notEqual(
      validateOfflineTestScript(badCmd),
      null,
      `负向自检失败：危险离线命令未被拦截 -> ${badCmd}`,
    );
  }
});
