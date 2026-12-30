// tests/architecture/layers.test.ts — 基于 TypeScript AST 的 7 包单向 DAG、跨包相对路径、ImportTypeNode 与隔离守卫（含负向自检）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import {
  buildRelativeImportGraph,
  collectSourceFiles,
  detectImportCycles,
  extractPackageRoot,
  inspectFileCapacity,
  inspectTsFileAst,
  resolveRelativePosix,
  validateRelativeExtensions,
  type SourceViolation,
} from '../support/ts-ast.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const FORBIDDEN_DOM_HTML_APIS = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'dangerouslySetInnerHTML',
] as const;
const UI_ENTRY_FILES = new Set([
  'packages/ui/src/index.ts',
  'packages/ui/src/boot.ts',
  'packages/ui/src/react-mount.tsx',
  'packages/ui/src/board-lifecycle.ts',
]);

const EXPECTED_PACKAGES = ['drivers', 'mcp', 'platform', 'protocol', 'sidecar', 'store', 'ui'] as const;

type PackageDir = (typeof EXPECTED_PACKAGES)[number];

const ALLOWED_WORKSPACE_DEPS: Readonly<Record<PackageDir, readonly string[]>> = {
  protocol: [],
  platform: ['@ovsr/protocol'],
  store: ['@ovsr/protocol', '@ovsr/platform'],
  drivers: ['@ovsr/protocol', '@ovsr/platform'],
  sidecar: ['@ovsr/protocol', '@ovsr/platform', '@ovsr/store', '@ovsr/drivers'],
  mcp: ['@ovsr/protocol', '@ovsr/platform'],
  ui: ['@ovsr/protocol'],
};

const ALLOWED_EXTERNAL_DEPS: Readonly<Record<PackageDir, readonly string[]>> = {
  protocol: [],
  platform: [],
  store: [],
  drivers: [],
  sidecar: [],
  mcp: [],
  ui: ['@modelcontextprotocol/ext-apps', 'react', 'react-dom', 'zod'],
};

const NODE_ALLOWED_PACKAGES = new Set<PackageDir>(['platform', 'store', 'drivers', 'sidecar', 'mcp']);

const LAYER_AST_OPTIONS = {
  forbiddenDomHtmlApis: FORBIDDEN_DOM_HTML_APIS,
  hostOnlyToolNames: HOST_ONLY_TOOL_NAMES,
} as const;

function inspectLayerAst(filePath: string, content: string) {
  return inspectTsFileAst(filePath, content, LAYER_AST_OPTIONS);
}

function validatePackageSource(
  pkgDir: PackageDir,
  relFile: string,
  content: string,
): SourceViolation[] {
  const violations: SourceViolation[] = [];

  if (relFile.endsWith('.tsx') && pkgDir !== 'ui') {
    violations.push({
      file: relFile,
      rule: 'tsx-only-in-ui',
      detail: `仅允许 @ovsr/ui 使用 .tsx 源码，包 @ovsr/${pkgDir} 严禁引入 .tsx 文件。`,
    });
  }

  const ast = inspectLayerAst(relFile, content);
  const allowedCodeExtensions = pkgDir === 'ui' ? ['.ts', '.tsx'] : ['.ts'];
  violations.push(...validateRelativeExtensions(relFile, ast.specifiers, allowedCodeExtensions));

  const allowedWorkspace = new Set(ALLOWED_WORKSPACE_DEPS[pkgDir]);
  const allowedExternal = new Set(ALLOWED_EXTERNAL_DEPS[pkgDir]);
  const ownSrcPrefix = `packages/${pkgDir}/src/`;

  for (const item of ast.specifiers) {
    const spec = item.specifier;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = resolveRelativePosix(relFile, spec);
      if (!target.startsWith(ownSrcPrefix)) {
        violations.push({
          file: relFile,
          rule: 'cross-package-relative-import',
          detail: `相对导入逃逸出当前包源码目录 ${ownSrcPrefix}：${spec} -> ${target}`,
        });
        continue;
      }
      if (
        pkgDir === 'protocol' &&
        relFile === 'packages/protocol/src/ui.ts' &&
        target.endsWith('/tools.ts')
      ) {
        violations.push({
          file: relFile,
          rule: 'protocol-ui-whitelist',
          detail: `@ovsr/protocol/ui 严禁引入工具清单：${spec}`,
        });
      }
      continue;
    }

    if (spec.startsWith('node:')) {
      if (!NODE_ALLOWED_PACKAGES.has(pkgDir)) {
        violations.push({
          file: relFile,
          rule: 'no-node-builtin',
          detail: `包 @ovsr/${pkgDir} 严禁导入 Node 内置模块：${spec}`,
        });
      }
      if (pkgDir === 'mcp' && spec === 'node:sqlite') {
        violations.push({
          file: relFile,
          rule: 'mcp-no-sqlite',
          detail: `@ovsr/mcp 严禁任何形式导入 node:sqlite（${item.kind}）。`,
        });
      }
      if (pkgDir === 'store' && spec === 'node:sqlite' && item.kind !== 'dynamic') {
        violations.push({
          file: relFile,
          rule: 'store-dynamic-sqlite-only',
          detail: `@ovsr/store 严禁静态或同步加载 node:sqlite（${item.kind}），必须使用动态 await import('node:sqlite')。`,
        });
      }
      continue;
    }

    const pkgRoot = extractPackageRoot(spec);
    if (pkgRoot.startsWith('@ovsr/')) {
      if (!allowedWorkspace.has(pkgRoot)) {
        violations.push({
          file: relFile,
          rule: 'dag-violation',
          detail: `包 @ovsr/${pkgDir} 违反 7 包单向 DAG，禁止导入 ${spec}（${item.kind}）`,
        });
      }
      if (pkgDir === 'ui' && spec !== '@ovsr/protocol/ui') {
        violations.push({
          file: relFile,
          rule: 'ui-protocol-subpath-only',
          detail: `@ovsr/ui 仅允许消费 @ovsr/protocol/ui 白名单，禁止导入 ${spec}（${item.kind}）`,
        });
      }
      continue;
    }

    if (!allowedExternal.has(pkgRoot)) {
      violations.push({
        file: relFile,
        rule: 'disallowed-external-dep',
        detail: `包 @ovsr/${pkgDir} 禁止导入未授权依赖：${spec}`,
      });
    }
  }

  if (ast.nonLiteralModuleLoads.length > 0) {
    violations.push({
      file: relFile,
      rule: 'non-literal-module-load',
      detail: `包 @ovsr/${pkgDir} 禁止不可静态判定的模块加载表达式：${[...new Set(ast.nonLiteralModuleLoads)].join(', ')}`,
    });
  }

  if (pkgDir === 'ui') {
    for (const api of ast.forbiddenDomHtmlApis) {
      violations.push({
        file: relFile,
        rule: 'ui-no-inner-html',
        detail: `@ovsr/ui 严禁使用危险 DOM HTML API：${api}。`,
      });
    }
    for (const token of ast.foundHostToolTokens) {
      violations.push({
        file: relFile,
        rule: 'ui-no-host-tools',
        detail: `@ovsr/ui 严禁包含主持工具令牌：${token}`,
      });
    }
    if (!UI_ENTRY_FILES.has(relFile)) {
      if (ast.hasSetInterval) {
        violations.push({
          file: relFile,
          rule: 'ui-non-entry-no-interval',
          detail: '非 index.ts/boot.ts 的 UI 模块严禁创建 setInterval 定时器。',
        });
      }
      if (ast.hasMountRootLookup) {
        violations.push({
          file: relFile,
          rule: 'ui-non-entry-no-root-lookup',
          detail: '非 index.ts/boot.ts 的 UI 模块严禁自行查找挂载根 #overseer-root。',
        });
      }
    }
  }

  return violations;
}

/** 校验 @ovsr/ui 内部模块依赖严格无环（DFS 有向环检测）。 */
function validateUiAcyclic(uiFiles: ReadonlyMap<string, string>): SourceViolation[] {
  const graph = buildRelativeImportGraph(uiFiles, LAYER_AST_OPTIONS);
  return detectImportCycles(graph).map((cycle) => ({
    file: cycle[0]!,
    rule: 'ui-internal-cycle',
    detail: `@ovsr/ui 存在内部循环依赖：${cycle.join(' -> ')}`,
  }));
}

/** 校验 @ovsr/platform 内部模块依赖严格无环（DFS 有向环检测）。 */
function validatePlatformAcyclic(platformFiles: ReadonlyMap<string, string>): SourceViolation[] {
  const graph = buildRelativeImportGraph(platformFiles, LAYER_AST_OPTIONS);
  return detectImportCycles(graph).map((cycle) => ({
    file: cycle[0]!,
    rule: 'platform-internal-cycle',
    detail: `@ovsr/platform 存在内部循环依赖：${cycle.join(' -> ')}`,
  }));
}

/** 递归校验 @ovsr/protocol/ui 可达模块闭包：严禁直接或间接引入 tools.ts 或主持工具令牌。 */
function validateProtocolUiClosure(fileMap: ReadonlyMap<string, string>): SourceViolation[] {
  const violations: SourceViolation[] = [];
  const entry = 'packages/protocol/src/ui.ts';
  const visited = new Set<string>();
  const queue = [entry];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const content = fileMap.get(current);
    if (content === undefined) continue;

    const ast = inspectLayerAst(current, content);
    for (const token of ast.foundHostToolTokens) {
      violations.push({
        file: current,
        rule: 'protocol-ui-no-host-tools',
        detail: `@ovsr/protocol/ui 可达闭包严禁包含主持工具令牌：${token}`,
      });
    }

    for (const item of ast.specifiers) {
      if (!item.specifier.startsWith('./') && !item.specifier.startsWith('../')) continue;
      const target = resolveRelativePosix(current, item.specifier);
      if (target === 'packages/protocol/src/tools.ts') {
        violations.push({
          file: current,
          rule: 'protocol-ui-whitelist',
          detail: `@ovsr/protocol/ui 可达闭包严禁间接引入 tools.ts：${item.specifier}`,
        });
        continue;
      }
      if (!visited.has(target)) {
        queue.push(target);
      }
    }
  }

  return violations;
}

test('精确 7 个扁平私有 workspace 包与 package.json 单向 DAG 声明合规', () => {
  const packagesDir = path.join(REPO_ROOT, 'packages');
  const actualDirs = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(actualDirs, [...EXPECTED_PACKAGES], 'packages/* 必须精确包含 7 个扁平子包。');

  for (const pkgDir of EXPECTED_PACKAGES) {
    const pkgJsonPath = path.join(packagesDir, pkgDir, 'package.json');
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      name?: string;
      private?: boolean;
      type?: string;
      exports?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    assert.equal(pkgJson.name, `@ovsr/${pkgDir}`);
    assert.equal(pkgJson.private, true, `${pkgDir} 必须为 private: true`);
    assert.equal(pkgJson.type, 'module', `${pkgDir} 必须为 type: module`);
    assert.ok(pkgJson.exports && Object.keys(pkgJson.exports).length > 0, `${pkgDir} 必须声明 exports`);

    for (const target of Object.values(pkgJson.exports)) {
      assert.ok(
        target.startsWith('./src/') && target.endsWith('.ts'),
        `${pkgDir} 的 exports 必须直指 ./src/*.ts，当前为 ${target}`,
      );
      assert.ok(
        fs.existsSync(path.join(packagesDir, pkgDir, target)),
        `${pkgDir} 的 export 目标不存在：${target}`,
      );
    }

    const allowedDeps = new Set([
      ...ALLOWED_WORKSPACE_DEPS[pkgDir],
      ...ALLOWED_EXTERNAL_DEPS[pkgDir],
    ]);
    for (const [depName, depRange] of Object.entries(pkgJson.dependencies ?? {})) {
      assert.ok(allowedDeps.has(depName), `${pkgDir}/package.json 声明了越界依赖：${depName}`);
      if (depName.startsWith('@ovsr/')) {
        assert.equal(depRange, 'workspace:*', `${pkgDir} 内部包依赖必须使用 workspace:*`);
      }
    }
  }
});

test('全仓 7 包源码满足单向 DAG、跨包相对路径阻断、ImportTypeNode 校验与相对 .ts 后缀', () => {
  const violations: SourceViolation[] = [];
  const platformFiles = new Map<string, string>();
  const protocolFiles = new Map<string, string>();
  const uiFiles = new Map<string, string>();

  for (const pkgDir of EXPECTED_PACKAGES) {
    const srcDir = path.join(REPO_ROOT, 'packages', pkgDir, 'src');
    for (const filePath of collectSourceFiles(srcDir, ['.ts', '.tsx'])) {
      const relFile = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
      const content = fs.readFileSync(filePath, 'utf8');
      if (pkgDir === 'platform') {
        platformFiles.set(relFile, content);
      } else if (pkgDir === 'protocol') {
        protocolFiles.set(relFile, content);
      } else if (pkgDir === 'ui') {
        uiFiles.set(relFile, content);
      }
      violations.push(...validatePackageSource(pkgDir, relFile, content));
    }
  }

  violations.push(...validatePlatformAcyclic(platformFiles));
  violations.push(...validateProtocolUiClosure(protocolFiles));
  violations.push(...validateUiAcyclic(uiFiles));

  // 校验 UI_ENTRY_FILES 仅包含真实存在的入口文件，且 packages/ui/src/index.ts 不含 .tsx 静态导入与副作用
  for (const entryRel of UI_ENTRY_FILES) {
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, entryRel)),
      `UI_ENTRY_FILES 包含不存在的文件：${entryRel}`,
    );
  }
  const uiIndexContent = uiFiles.get('packages/ui/src/index.ts');
  assert.ok(uiIndexContent, '缺少 packages/ui/src/index.ts');
  const uiIndexAst = inspectLayerAst('packages/ui/src/index.ts', uiIndexContent);
  for (const spec of uiIndexAst.specifiers) {
    assert.equal(
      spec.specifier.endsWith('.tsx'),
      false,
      `packages/ui/src/index.ts 严禁静态导入 .tsx（以兼容 Node 22 test:portable）：${spec.specifier}`,
    );
  }
  assert.equal(uiIndexAst.hasSetInterval, false, 'packages/ui/src/index.ts 导入零副作用，严禁直接创建 setInterval');
  assert.equal(uiIndexAst.hasMountRootLookup, false, 'packages/ui/src/index.ts 导入零副作用，严禁直接查找 #overseer-root');

  // 校验 board.css 必留选择器与禁用 .ov-salon-
  const boardCss = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'ui', 'src', 'board.css'), 'utf8');
  assert.equal(boardCss.includes('.ov-salon-'), false, 'board.css 严禁包含 .ov-salon-');
  for (const requiredSelector of [
    '.ov-case-waiting',
    '.ov-case-occupancy',
    '.ov-case-post-list',
    'max-width: 460px',
  ]) {
    assert.ok(boardCss.includes(requiredSelector), `board.css 缺少必需样式：${requiredSelector}`);
  }

  for (const extraDir of ['scripts', 'tests']) {
    for (const filePath of collectSourceFiles(path.join(REPO_ROOT, extraDir), ['.ts', '.tsx'])) {
      const relFile = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
      const content = fs.readFileSync(filePath, 'utf8');
      if (relFile.endsWith('.tsx')) {
        violations.push({
          file: relFile,
          rule: 'tsx-only-in-ui',
          detail: `${extraDir}/ 目录严禁存放 .tsx 文件。`,
        });
      }
      const ast = inspectLayerAst(relFile, content);
      violations.push(...validateRelativeExtensions(relFile, ast.specifiers));
    }
  }

  assert.deepEqual(
    violations,
    [],
    `架构守卫发现违规：\n${violations.map((v) => `- [${v.rule}] ${v.file}: ${v.detail}`).join('\n')}`,
  );
});

test('负向自检：越界导入、跨包相对导入、ImportTypeNode、间接工具泄露与缺失 .ts 后缀均被拦截', () => {
  // 1. 裸包越界导入（mcp -> store, platform -> drivers）
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake.ts',
      "import { openStore } from '@ovsr/store';\nvoid openStore;\n",
    ).some((v) => v.rule === 'dag-violation'),
  );
  assert.ok(
    validatePackageSource(
      'platform',
      'packages/platform/src/fake.ts',
      "import { probeDriver } from '@ovsr/drivers/probe';\nvoid probeDriver;\n",
    ).some((v) => v.rule === 'dag-violation'),
  );

  // 2. 跨包相对导入越界（mcp -> ../../store, platform -> ../../drivers, ui -> ../../protocol/tools）
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake-rel.ts',
      "import { openStore } from '../../store/src/index.ts';\nvoid openStore;\n",
    ).some((v) => v.rule === 'cross-package-relative-import'),
  );
  assert.ok(
    validatePackageSource(
      'platform',
      'packages/platform/src/fake-rel.ts',
      "import { DriverRegistry } from '../../drivers/src/registry.ts';\nvoid DriverRegistry;\n",
    ).some((v) => v.rule === 'cross-package-relative-import'),
  );
  assert.ok(
    validatePackageSource(
      'ui',
      'packages/ui/src/fake-rel.ts',
      "import type { CanonicalToolName } from '../../protocol/src/tools.ts';\nexport type X = CanonicalToolName;\n",
    ).some((v) => v.rule === 'cross-package-relative-import'),
  );

  // 3. ImportTypeNode 类型导入越界
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake-import-type.ts',
      "export type S = import('@ovsr/store').StoreHandle;\n",
    ).some((v) => v.rule === 'dag-violation'),
  );
  assert.ok(
    validatePackageSource(
      'platform',
      'packages/platform/src/fake-import-type.ts',
      "export type D = import('@ovsr/drivers').DriverId;\n",
    ).some((v) => v.rule === 'dag-violation'),
  );
  assert.ok(
    validatePackageSource(
      'ui',
      'packages/ui/src/fake-import-type.ts',
      "export type T = import('@ovsr/protocol/tools').CanonicalToolName;\n",
    ).some((v) => v.rule === 'ui-protocol-subpath-only'),
  );
  assert.ok(
    validatePackageSource(
      'protocol',
      'packages/protocol/src/fake-import-type.ts',
      "export type F = import('node:fs').Stats;\n",
    ).some((v) => v.rule === 'no-node-builtin'),
  );

  // 4. protocol/ui 经中间模块间接引用 tools.ts 被闭包守卫拦截
  const syntheticProtocol = new Map<string, string>([
    ['packages/protocol/src/ui.ts', "export * from './helper.ts';\n"],
    ['packages/protocol/src/helper.ts', "export * from './tools.ts';\n"],
  ]);
  assert.ok(
    validateProtocolUiClosure(syntheticProtocol).some((v) => v.rule === 'protocol-ui-whitelist'),
  );

  // 5. store 静态导入与同步 require('node:sqlite') / createRequire 均拦截，仅动态 await import 放行；mcp 动态导入仍封死
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake.ts',
      "import { DatabaseSync } from 'node:sqlite';\nvoid DatabaseSync;\n",
    ).some((v) => v.rule === 'store-dynamic-sqlite-only'),
  );
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake-require.ts',
      "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const db = require('node:sqlite');\n",
    ).some((v) => v.rule === 'store-dynamic-sqlite-only'),
  );
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake-create-require.ts',
      "import { createRequire } from 'node:module';\nexport const db = createRequire(import.meta.url)('node:sqlite');\n",
    ).some((v) => v.rule === 'store-dynamic-sqlite-only'),
  );
  assert.deepEqual(
    validatePackageSource(
      'store',
      'packages/store/src/fake-ok.ts',
      "export async function load() { return await import('node:sqlite'); }\n",
    ),
    [],
  );
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake-sqlite.ts',
      "export async function load() { return await import('node:sqlite'); }\n",
    ).some((v) => v.rule === 'mcp-no-sqlite'),
  );
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake-nonliteral-import.ts',
      "const target = '@ovsr/store';\nexport async function load() { return await import(target); }\n",
    ).some((v) => v.rule === 'non-literal-module-load'),
  );
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake-nonliteral-require.ts',
      "import { createRequire } from 'node:module';\nconst mod = 'node:sqlite';\nexport const db = createRequire(import.meta.url)(mod);\n",
    ).some((v) => v.rule === 'non-literal-module-load'),
  );
  // 5b. 补齐 3 类 createRequire / getBuiltinModule 绕过形态（别名导入、解构赋值、下标计算访问）
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake-alias-create-require.ts',
      "import { createRequire as cr } from 'node:module';\nexport const loader = cr;\n",
    ).some((v) => v.rule === 'non-literal-module-load'),
  );
  assert.ok(
    validatePackageSource(
      'store',
      'packages/store/src/fake-destructure-builtin.ts',
      "const { getBuiltinModule: g } = process as unknown as Record<string, unknown>;\nexport const fn = g;\n",
    ).some((v) => v.rule === 'non-literal-module-load'),
  );
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/fake-computed-builtin.ts',
      "const p = process as unknown as Record<string, unknown>;\nexport const fn = p['get' + 'BuiltinModule'];\n",
    ).some((v) => v.rule === 'non-literal-module-load'),
  );

  // 6. ui 禁用 node:*、innerHTML/outerHTML/insertAdjacentHTML、主持工具名、非入口 setInterval/挂载根与内部环
  const uiViolations = validatePackageSource(
    'ui',
    'packages/ui/src/fake-ui.ts',
    [
      "import fs from 'node:fs';",
      "import { CANONICAL_TOOL_NAMES } from '@ovsr/protocol/tools';",
      "export function bad(el: { innerHTML: string; outerHTML: string; insertAdjacentHTML: (p: string, s: string) => void }) {",
      "  el.innerHTML = 'overseer_dispatch';",
      "  el.outerHTML = 'x';",
      "  el.insertAdjacentHTML('beforeend', 'y');",
      "  setInterval(() => {}, 1000);",
      "  document.getElementById('overseer-root');",
      '  void fs; void CANONICAL_TOOL_NAMES;',
      '}',
    ].join('\n'),
  );
  assert.ok(uiViolations.some((v) => v.rule === 'no-node-builtin'));
  assert.ok(uiViolations.some((v) => v.rule === 'ui-protocol-subpath-only'));
  assert.equal(uiViolations.filter((v) => v.rule === 'ui-no-inner-html').length, 3);
  assert.ok(uiViolations.some((v) => v.rule === 'ui-no-host-tools'));
  assert.ok(uiViolations.some((v) => v.rule === 'ui-non-entry-no-interval'));
  assert.ok(uiViolations.some((v) => v.rule === 'ui-non-entry-no-root-lookup'));

  const cyclicUi = new Map<string, string>([
    ['packages/ui/src/a.ts', "import { b } from './b.ts'; export const a = b;\n"],
    ['packages/ui/src/b.ts', "import { a } from './a.ts'; export const b = a;\n"],
  ]);
  assert.ok(validateUiAcyclic(cyclicUi).some((v) => v.rule === 'ui-internal-cycle'));

  const cyclicPlatform = new Map<string, string>([
    ['packages/platform/src/layout.ts', "import { foldFrozenCwdKey } from './workspace.ts'; export const x = foldFrozenCwdKey;\n"],
    ['packages/platform/src/workspace.ts', "import { realpathSafe } from './layout.ts'; export const y = realpathSafe;\n"],
  ]);
  assert.ok(validatePlatformAcyclic(cyclicPlatform).some((v) => v.rule === 'platform-internal-cycle'));

  // 6b. React 19 / .tsx 边界：自有 .tsx 含 dangerouslySetInnerHTML、innerHTML 或静态拼接计算键必被拦截；非 @ovsr/ui .tsx 与 react 依赖必被拦截
  const badUiTsx = validatePackageSource(
    'ui',
    'packages/ui/src/BadView.tsx',
    [
      "import { useState } from 'react';",
      'export function BadView({ html, el }: { html: string; el: Record<string, unknown> }) {',
      "  const [x] = useState(html); el['innerHTML'] = x;",
      "  Object.assign(el, { ['outer' + 'HTML']: x });",
      '  return <div dangerouslySetInnerHTML={{ __html: x }} />;',
      '}',
    ].join('\n'),
  );
  assert.equal(badUiTsx.filter((v) => v.rule === 'ui-no-inner-html').length, 3);

  assert.deepEqual(
    validatePackageSource(
      'ui',
      'packages/ui/src/OkView.tsx',
      [
        "import { useSyncExternalStore } from 'react';",
        "import { createRoot } from 'react-dom/client';",
        "import { BoardApp } from './BoardApp.tsx';",
        'export { useSyncExternalStore, createRoot, BoardApp };',
      ].join('\n'),
    ),
    [],
  );

  assert.ok(
    validatePackageSource(
      'protocol',
      'packages/protocol/src/Bad.tsx',
      'export const x = <div />;\n',
    ).some((v) => v.rule === 'tsx-only-in-ui'),
  );
  assert.ok(
    validatePackageSource(
      'mcp',
      'packages/mcp/src/bad-react.ts',
      "import React from 'react';\nvoid React;\n",
    ).some((v) => v.rule === 'disallowed-external-dep'),
  );
  assert.ok(
    validatePackageSource(
      'sidecar',
      'packages/sidecar/src/bad-tsx-import.ts',
      "export * from './view.tsx';\n",
    ).some((v) => v.rule === 'relative-ts-extension'),
  );

  // 7. 相对导入缺失 .ts 后缀
  assert.ok(
    validatePackageSource(
      'protocol',
      'packages/protocol/src/fake-ext.ts',
      "export * from './version';\n",
    ).some((v) => v.rule === 'relative-ts-extension'),
  );
  // 8. 非阻塞单文件容量提示分级（ok / near_limit / over_limit）
  const over801 = Array.from({ length: 801 }, () => '// over').join('\n');
  assert.equal(inspectFileCapacity('a.ts', 'const a = 1;\n').level, 'ok');
  assert.equal(
    inspectFileCapacity('b.ts', Array.from({ length: 700 }, () => '// x').join('\n')).level,
    'near_limit',
  );
  assert.equal(inspectFileCapacity('c.ts', over801).level, 'over_limit');
});
