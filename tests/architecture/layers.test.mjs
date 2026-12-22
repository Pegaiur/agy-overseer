// tests/architecture/layers.test.mjs — 集中收拢全仓静态架构守卫：
// 单向分层 DAG、已拆除/退休模块清单、UI 8 模块无环纯度、src/store 零静态 node:sqlite、scripts/lib DAG 与版本清单一致性。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { SEMVER_RE, checkVersionSync } from '../../scripts/version.mjs';
import { REPO_ROOT, withTempDir } from '../support/env.mjs';
import { extractModuleSpecifiers, stripComments } from '../support/source-scan.mjs';

function listMjsFiles(dirPath) {
  return fs.readdirSync(dirPath).filter((n) => n.endsWith('.mjs')).sort();
}

function walkMjsFiles(dirPath) {
  const out = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) out.push(...walkMjsFiles(full));
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

function assertAcyclicGraph(graph, label) {
  const color = new Map();
  const dfs = (node) => {
    assert.notEqual(color.get(node), 1, `${label} 存在循环依赖：${node}`);
    if (color.get(node) === 2) return;
    color.set(node, 1);
    for (const next of graph.get(node) || []) {
      dfs(next);
    }
    color.set(node, 2);
  };
  for (const node of graph.keys()) {
    dfs(node);
  }
}

test('1. 已彻底拆除与退役模块/目录均不存在', () => {
  const dismantled = [
    // AGENTS.md 第 7 条彻底拆除清单
    'src/shared/policy.mjs',
    'src/shared/salon.mjs',
    'src/ctl/config.mjs',
    'src/ui/salon-card.mjs',
    'native/win-acl-check.cs',
    'native/win-job-runner.cs',
    'src/adapters/win-job.mjs',
    'src/sidecar/worktree-retention-target.mjs',
    'plugin/runtime/setup.mjs',
    'plugin/runtime/wait-run.mjs',
    'scripts/deploy.mjs',
    'scripts/lib/configure-policy.mjs',
    'plugin/sidecars/daemon',
    // v4 已退休旧模块
    'src/store/schema.mjs',
    'src/store/runs.mjs',
    'src/store/run-mutations.mjs',
    'src/store/run-projections.mjs',
    'src/store/run-queries.mjs',
    'src/store/salon-state.mjs',
    'src/store/salon-mutations.mjs',
    'src/store/salon-queries.mjs',
    'src/sidecar/salon.mjs',
    'src/sidecar/salon-advance.mjs',
    'src/sidecar/salon-audit.mjs',
    'src/sidecar/salon-dispatch.mjs',
    'src/sidecar/salon-eval.mjs',
    'src/sidecar/salon-settlement.mjs',
    // 已退役插件目录
    'plugin/agents',
    'plugin/subagents',
  ];
  for (const rel of dismantled) {
    assert.throws(
      () => fs.lstatSync(path.join(REPO_ROOT, ...rel.split('/'))),
      (err) => err?.code === 'ENOENT',
      `已拆除/退役路径必须不存在：${rel}`,
    );
  }
});

function buildDirImportGraph(dirPath, files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const name of files) {
    const filePath = path.join(dirPath, name);
    const src = fs.readFileSync(filePath, 'utf8');
    const deps = [];
    for (const { spec } of extractModuleSpecifiers(src)) {
      if (!spec.startsWith('.') || !spec.endsWith('.mjs')) continue;
      const resolved = path.resolve(path.dirname(filePath), spec);
      const relToDir = path.relative(dirPath, resolved).replace(/\\/g, '/');
      if (fileSet.has(relToDir) && !deps.includes(relToDir)) {
        deps.push(relToDir);
      }
    }
    graph.set(name, deps);
  }
  return graph;
}

function assertAcyclicDir(dirPath, label) {
  const files = walkMjsFiles(dirPath).map((absPath) => path.relative(dirPath, absPath).replace(/\\/g, '/'));
  assertAcyclicGraph(buildDirImportGraph(dirPath, files), label);
}

function extractFunctionBlock(code, headerRe) {
  const match = headerRe.exec(code);
  assert.ok(match, `未找到允许的 realpathSync 封装函数：${headerRe}`);
  const openParenIdx = match.index + match[0].length - 1;
  let parenDepth = 0;
  let closeParenIdx = -1;
  for (let i = openParenIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParenIdx = i;
        break;
      }
    }
  }
  assert.ok(closeParenIdx >= 0, `未找到函数参数右括号：${headerRe}`);
  const openBraceIdx = code.indexOf('{', closeParenIdx + 1);
  assert.ok(openBraceIdx >= 0, `未找到函数体左花括号：${headerRe}`);
  let depth = 0;
  for (let i = openBraceIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          body: code.slice(openBraceIdx, i + 1),
          rest: code.slice(0, match.index) + code.slice(i + 1),
        };
      }
    }
  }
  assert.fail(`函数体花括号未闭合：${headerRe}`);
}

test('2. src/ 单向分层导入 DAG、src/store 零静态 node:sqlite 与子域解耦守卫', () => {
  const srcDir = path.join(REPO_ROOT, 'src');
  const sharedDir = path.join(srcDir, 'shared');
  const platformDir = path.join(srcDir, 'platform');
  const storeDir = path.join(srcDir, 'store');
  const adaptersDir = path.join(srcDir, 'adapters');
  const ctlDir = path.join(srcDir, 'ctl');
  const sidecarDir = path.join(srcDir, 'sidecar');
  const mcpDir = path.join(srcDir, 'mcp');

  // shared：除 paths.mjs 仅允许 node:path 外，零 node:*、零 process.env、零上层导入（含子目录）
  for (const absFile of walkMjsFiles(sharedDir)) {
    const name = path.relative(sharedDir, absFile).replace(/\\/g, '/');
    const baseName = path.basename(absFile);
    const src = fs.readFileSync(absFile, 'utf8');
    const specs = extractModuleSpecifiers(src);
    assert.equal(/\bprocess\.env\b/.test(stripComments(src)), false, `src/shared/${name} 不得读取 process.env`);
    for (const { spec } of specs) {
      assert.equal(
        /^\.\.\/(platform|store|adapters|ctl|sidecar|mcp|ui)\//.test(spec),
        false,
        `src/shared/${name} 不得导入 ${spec}`,
      );
      if (name === 'paths.mjs') {
        if (spec.startsWith('node:')) {
          assert.equal(spec, 'node:path', 'src/shared/paths.mjs 仅允许导入 node:path');
        }
      } else {
        assert.equal(spec.startsWith('node:'), false, `src/shared/${name} 必须零 node:* 依赖`);
      }
    }
    if (name === 'wait-schema.mjs') {
      assert.equal(specs.length, 0, 'src/shared/wait-schema.mjs 必须是零导入纯模块');
    }
    if (name === 'workers.mjs') {
      assert.equal(specs.length, 0, 'src/shared/workers.mjs 必须是零导入纯模块');
    }
    if (
      ['primitives.mjs', 'workers.mjs', 'case.mjs', 'peer.mjs'].includes(name) ||
      /^protocol(?:-[^/]+)?\.mjs$/.test(baseName)
    ) {
      assert.equal(/\boverseer_[a-z_]+\b/.test(src), false, `src/shared/${name} 不得包含 overseer_* 工具名`);
    }
    if (name === 'wait.mjs') {
      assert.equal(/_bindWaitToolDefs|\bvar\b|WAIT_NEXT_HINTS/.test(src), false, 'src/shared/wait.mjs 不得残留反向 var 绑定');
    }
  }

  // platform：零上层导入
  for (const name of listMjsFiles(platformDir)) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(platformDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(store|adapters|ctl|sidecar|mcp|ui)\//.test(spec), false, `src/platform/${name} 不得导入 ${spec}`);
    }
  }

  // store：零顶层静态 import/export 'node:sqlite'、零上层导入、子域无环
  for (const name of listMjsFiles(storeDir)) {
    const src = fs.readFileSync(path.join(storeDir, name), 'utf8');
    const specs = extractModuleSpecifiers(src);
    for (const { spec, isStatic } of specs) {
      assert.equal(spec === 'node:sqlite' && isStatic, false, `src/store/${name} 严禁静态导入或重导出 node:sqlite`);
      assert.equal(/^\.\.\/(adapters|ctl|sidecar|mcp|ui)\//.test(spec), false, `src/store/${name} 不得导入 ${spec}`);
    }
  }
  const wsSrc = fs.readFileSync(path.join(storeDir, 'cases-workspaces.mjs'), 'utf8');
  const qSrc = fs.readFileSync(path.join(storeDir, 'cases-queries.mjs'), 'utf8');
  assert.equal(/from '\.\/(?:cases|cases-queries|posts|visibility)\.mjs'/.test(wsSrc), false, 'cases-workspaces.mjs 不得反向导入上层子域');
  assert.equal(/from '\.\/cases\.mjs'/.test(qSrc), false, 'cases-queries.mjs 不得反向导入 cases.mjs');

  // adapters：零上层导入；hermes-acp 复用中立 acp-options
  for (const name of listMjsFiles(adaptersDir)) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(adaptersDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(ctl|sidecar|mcp|ui)\//.test(spec), false, `src/adapters/${name} 不得导入 ${spec}`);
    }
  }
  const hermesSrc = fs.readFileSync(path.join(adaptersDir, 'hermes-acp.mjs'), 'utf8');
  assert.equal(hermesSrc.includes('agy-exe.mjs'), false, 'hermes-acp.mjs 不得导入 agy-exe.mjs');
  assert.equal(hermesSrc.includes('acp-options.mjs'), true, 'hermes-acp.mjs 应复用中立 acp-options.mjs');

  // ctl：零上层与 adapters 导入，复用共享 process-tree 与 acp-options
  for (const name of listMjsFiles(ctlDir)) {
    const src = fs.readFileSync(path.join(ctlDir, name), 'utf8');
    const specs = extractModuleSpecifiers(src);
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(store|adapters|sidecar|mcp|ui)\//.test(spec), false, `src/ctl/${name} 不得导入 ${spec}`);
    }
    if (name.startsWith('workers')) {
      assert.equal(src.includes('defaultTaskkillTree'), false, `src/ctl/${name} 不得保留手写 taskkill 副本`);
    }
  }
  const probeSrc = fs.readFileSync(path.join(ctlDir, 'workers-probe.mjs'), 'utf8');
  assert.equal(probeSrc.includes("from '../platform/acp-options.mjs'"), true);
  assert.equal(probeSrc.includes("from '../platform/process-tree.mjs'"), true);
  assert.equal(probeSrc.includes('taskkill.exe'), false);

  // sidecar（除 entry.mjs）：零 adapters/store/mcp/ui 导入；case-settlement 不得反向依赖 case-advance
  for (const name of listMjsFiles(sidecarDir)) {
    if (name === 'entry.mjs') continue;
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(sidecarDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(adapters|store|mcp|ui)\//.test(spec), false, `src/sidecar/${name} 不得导入 ${spec}`);
    }
  }
  const settlementSrc = fs.readFileSync(path.join(sidecarDir, 'case-settlement.mjs'), 'utf8');
  assert.equal(/case-advance\.mjs/.test(settlementSrc), false, 'case-settlement.mjs 严禁反向依赖 case-advance.mjs');
  const entrySrc = fs.readFileSync(path.join(sidecarDir, 'entry.mjs'), 'utf8');
  assert.ok(entrySrc.includes('isDirectSidecarExecution'));
  assert.ok(entrySrc.includes('overseer-v4.sqlite'));
  assert.ok(entrySrc.includes("'runs-v4'"));

  // mcp：零 adapters/store/sidecar/ui 导入；无硬编码 SUPPORTED_PROTOCOL_VERSIONS
  for (const name of listMjsFiles(mcpDir)) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(mcpDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(adapters|store|sidecar|ui)\//.test(spec), false, `src/mcp/${name} 不得导入 ${spec}`);
    }
  }
  for (const rel of ['src/mcp/server.mjs', 'src/mcp/peer-server.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/const SUPPORTED_PROTOCOL_VERSIONS\b/.test(src), false, `${rel} 不得硬编码 SUPPORTED_PROTOCOL_VERSIONS`);
  }

  // shared/store/sidecar 子模块导入图均须无环（与 src/ui、scripts/lib 齐平）
  assertAcyclicDir(sharedDir, 'src/shared');
  assertAcyclicDir(storeDir, 'src/store');
  assertAcyclicDir(sidecarDir, 'src/sidecar');

  // 全量 src/ 严禁裸 fs.realpathSync(；仅允许 fs-security.mjs#realpathSafe 与 discovery.mjs#resolveRealPathBoundedAsync 函数体内受控使用 fsImpl.realpathSync
  const realpathSyncAllowedFns = new Map([
    ['src/platform/fs-security.mjs', /export\s+function\s+realpathSafe\s*\(/],
    ['src/platform/discovery.mjs', /export\s+async\s+function\s+resolveRealPathBoundedAsync\s*\(/],
  ]);
  for (const file of walkMjsFiles(srcDir)) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    assert.equal(
      /\bfs\.realpathSync(?:\.native)?\s*\(/.test(code),
      false,
      `${rel} 严禁裸调 fs.realpathSync(，请改用 src/platform/fs-security.mjs 的 realpathSafe`,
    );
    const allowedHeaderRe = realpathSyncAllowedFns.get(rel);
    if (!allowedHeaderRe) {
      assert.equal(
        /\brealpathSync(?:\.native)?\s*\(/.test(code),
        false,
        `${rel} 严禁直接调用 realpathSync(，请改用 realpathSafe`,
      );
      continue;
    }
    const { body, rest } = extractFunctionBlock(code, allowedHeaderRe);
    assert.equal(
      /\brealpathSync(?:\.native)?\s*\(/.test(rest),
      false,
      `${rel} 仅允许在指定封装函数体内调用 fsImpl.realpathSync(，函数外严禁直接调用`,
    );
    const nativeCalls = body.match(/\bfsImpl\.realpathSync\.native\s*\(/g) ?? [];
    const plainCalls = body.match(/\bfsImpl\.realpathSync\s*\(/g) ?? [];
    const allCalls = body.match(/\brealpathSync(?:\.native)?\s*\(/g) ?? [];
    assert.ok(nativeCalls.length <= 1, `${rel} 允许函数体内最多 1 处 fsImpl.realpathSync.native(`);
    assert.ok(plainCalls.length <= 1, `${rel} 允许函数体内最多 1 处 fsImpl.realpathSync(`);
    assert.equal(
      allCalls.length,
      nativeCalls.length + plainCalls.length,
      `${rel} 允许函数体内仅可使用 fsImpl.realpathSync[.native](`,
    );
  }

  // 全量 src/ 严禁导入已拆除的 wait-run.mjs；关键模块不重复定义 isPlainObject / 状态 Set
  for (const file of walkMjsFiles(srcDir)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"][^'"]*wait-run\.mjs['"]|import\s*\(\s*['"][^'"]*wait-run\.mjs['"]/.test(text),
      false,
      `${file} 严禁导入 plugin/runtime/wait-run.mjs`,
    );
  }
  for (const rel of [
    'src/sidecar/ipc.mjs',
    'src/mcp/server.mjs',
    'src/mcp/wait-queries.mjs',
    'src/sidecar/case-engine.mjs',
    'src/sidecar/case-settlement.mjs',
    'src/sidecar/case-advance.mjs',
    'src/sidecar/peer.mjs',
    'src/store/cases.mjs',
    'src/store/cases-workspaces.mjs',
    'src/store/cases-queries.mjs',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/function isPlainObject\b/.test(src), false, `${rel} 不得重复定义 isPlainObject`);
    assert.equal(/\bconst (?:TERMINAL_SET|TERMINAL_STATUS_SET|ACTIVE_STATUS_SET)\b/.test(src), false, `${rel} 不得重复构造状态 Set`);
  }
});

test('3. src/ui 8 模块无环纯度与 CSS 契约守卫', () => {
  const uiDir = path.join(REPO_ROOT, 'src', 'ui');
  const uiFiles = listMjsFiles(uiDir);
  assert.deepEqual(uiFiles, [
    'board.mjs',
    'case-card.mjs',
    'controller.mjs',
    'markdown.mjs',
    'primitives.mjs',
    'run-card.mjs',
    'shell.mjs',
    'state-store.mjs',
  ]);

  const allowedExternal = new Set([
    '@modelcontextprotocol/ext-apps',
    'zod/v4',
    '../shared/primitives.mjs',
    '../shared/workers.mjs',
    '../shared/worktree-retention.mjs',
  ]);
  const forbiddenTokens = [
    'overseer_dispatch',
    'overseer_salon',
    'overseer_case',
    'overseer_wait',
    'overseer_submit_wait',
    'shared/contract.mjs',
    'shared/tool-defs.mjs',
    'shared/case.mjs',
    'shared/peer.mjs',
    'shared/paths.mjs',
  ];

  const graph = new Map();
  for (const name of uiFiles) {
    const src = fs.readFileSync(path.join(uiDir, name), 'utf8');
    assert.equal(/['"]node:/.test(src), false, `src/ui/${name} 严禁导入 node:*`);
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `src/ui/${name} 严禁 innerHTML`);
    for (const tok of forbiddenTokens) {
      assert.equal(src.includes(tok), false, `src/ui/${name} 严禁包含 ${tok}`);
    }
    const deps = [];
    for (const { spec } of extractModuleSpecifiers(src)) {
      if (spec.startsWith('./') && spec.endsWith('.mjs')) {
        const target = spec.slice(2);
        assert.ok(uiFiles.includes(target), `src/ui/${name} 引用了未知模块 ${spec}`);
        deps.push(target);
      } else {
        assert.ok(allowedExternal.has(spec), `src/ui/${name} 包含非白名单依赖 ${spec}`);
      }
    }
    graph.set(name, deps);
    if (name !== 'board.mjs') {
      assert.equal(/\bdocument\.getElementById\s*\(\s*['"]overseer-root['"]/.test(src), false);
      assert.equal(/\bsetInterval\s*\(/.test(src), false);
    }
  }
  assertAcyclicGraph(graph, 'src/ui');

  const css = fs.readFileSync(path.join(uiDir, 'board.css'), 'utf8');
  assert.ok(css.includes('.ov-case-waiting'));
  assert.ok(css.includes('.ov-case-occupancy'));
  assert.ok(css.includes('.ov-case-post-list'));
  assert.ok(css.includes('@container ov-summary (min-width: 460px)'));
  assert.equal(css.includes('.ov-salon-'), false);
});

test('4. scripts/lib/*.mjs 分层 DAG 无环守卫', () => {
  const libDir = path.join(REPO_ROOT, 'scripts', 'lib');
  const libFiles = listMjsFiles(libDir);
  const graph = new Map();
  for (const file of libFiles) {
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    const deps = [];
    for (const { spec } of extractModuleSpecifiers(src)) {
      if (spec.startsWith('./') && spec.endsWith('.mjs')) {
        deps.push(spec.slice(2));
      }
    }
    graph.set(file, deps);
  }
  assertAcyclicGraph(graph, 'scripts/lib');
});

test('5. 版本与插件清单一致性守卫（含无 repo-root.json 定位器检查）', () => {
  assert.match(OVERSEER_VERSION, SEMVER_RE);
  const versionCheck = checkVersionSync(REPO_ROOT);
  assert.equal(versionCheck.ok, true, versionCheck.errors.join('\n'));
  assert.equal(versionCheck.version, OVERSEER_VERSION);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, OVERSEER_VERSION);
  assert.equal(pkg.private, true);

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.version, OVERSEER_VERSION);
  assert.ok(manifest.description.startsWith(`v${OVERSEER_VERSION} `));
  assert.equal(Object.hasOwn(manifest, 'disabled'), false);
  assert.equal(manifest.description.includes('overseer-coordinator'), false);
  assert.equal(manifest.description.includes('overseer-aide'), false);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 0);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin', 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg?.mcpServers?.overseer?.args?.[0], '${PLUGIN_ROOT}/runtime/run-mcp.mjs');

  for (const rel of [
    'plugin/rules/AGENTS.md',
    'plugin/skills/overseer/SKILL.md',
    'plugin/skills/overseer/workers-config.md',
  ]) {
    const absPath = path.join(REPO_ROOT, ...rel.split('/'));
    assert.equal(fs.lstatSync(absPath).isFile(), true, `${rel} 须为普通文件`);
    assert.ok(fs.readFileSync(absPath, 'utf8').trim().length > 0, `${rel} 不得为空`);
  }

  for (const rel of ['plugin/runtime/run-mcp.mjs', 'plugin/runtime/run-sidecar.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8');
    assert.equal(src.includes('repo-root.json'), false, `${rel} 不得引用 repo-root.json`);
    assert.equal(src.includes('DEV_LOCATOR_MISSING'), false, `${rel} 不得包含 DEV_LOCATOR_MISSING`);
  }
});

test('6. extractModuleSpecifiers 正确解析连续静态导入、副作用导入、重导出与动态 import()', (t) => {
  const sample = [
    "import fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite';",
    "import '../../../scripts/build.mjs'",
    "import path from 'node:path';",
    "export { x } from './other.mjs'; import './side.mjs';",
    "export async function load() { return import('node:crypto'); }",
  ].join('\n');
  assert.deepEqual(
    extractModuleSpecifiers(sample).map(({ spec, kind, isStaticImport, isStatic }) => ({ spec, kind, isStaticImport, isStatic })),
    [
      { spec: 'node:fs', kind: 'import', isStaticImport: true, isStatic: true },
      { spec: 'node:sqlite', kind: 'import', isStaticImport: true, isStatic: true },
      { spec: '../../../scripts/build.mjs', kind: 'import', isStaticImport: true, isStatic: true },
      { spec: 'node:path', kind: 'import', isStaticImport: true, isStatic: true },
      { spec: './other.mjs', kind: 'export', isStaticImport: false, isStatic: true },
      { spec: './side.mjs', kind: 'import', isStaticImport: true, isStatic: true },
      { spec: 'node:crypto', kind: 'dynamic', isStaticImport: false, isStatic: false },
    ],
  );

  // 自检：buildDirImportGraph 必须解析 ../<dir>/*.mjs 回导与嵌套子目录环并触发循环依赖断言
  const subDir = path.join(withTempDir(t, 'ovsr-cycle-check-'), 'shared');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'protocol.mjs'), "export { x } from './protocol-plan.mjs';\n", 'utf8');
  fs.writeFileSync(path.join(subDir, 'protocol-plan.mjs'), "import '../shared/protocol.mjs'; export const x = 1;\n", 'utf8');
  assert.throws(
    () => assertAcyclicDir(subDir, 'self-check'),
    /循环依赖/,
    'assertAcyclicDir 必须拦截经 ../shared/*.mjs 回导形成的环',
  );

  const nestedDir = path.join(withTempDir(t, 'ovsr-nested-cycle-check-'), 'shared');
  fs.mkdirSync(path.join(nestedDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(nestedDir, 'protocol.mjs'), "export { y } from './sub/example.mjs';\n", 'utf8');
  fs.writeFileSync(path.join(nestedDir, 'sub', 'example.mjs'), "import '../protocol.mjs'; export const y = 1;\n", 'utf8');
  assert.throws(
    () => assertAcyclicDir(nestedDir, 'nested-self-check'),
    /循环依赖/,
    'assertAcyclicDir 必须拦截子目录回导形成的环',
  );
});
