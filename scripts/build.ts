// scripts/build.ts — 零正则 Hack 静态构建 + metafile 与单次 AST 隔离断言

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild, { type Metafile } from 'esbuild';
import ts from 'typescript';
import {
  OVERSEER_VERSION,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BOARD_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface BuildOptions {
  readonly profile?: PluginProfile;
  readonly outDir?: string;
}

export interface BuildArtifacts {
  readonly profile: PluginProfile;
  readonly mcpBundlePath: string;
  readonly sidecarBundlePath: string;
  readonly boardHtmlPath: string;
  readonly mcpBytes: number;
  readonly sidecarBytes: number;
  readonly boardHtmlBytes: number;
}

interface BundleAstSummary {
  readonly staticImports: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly requireCalls: readonly string[];
  readonly nonLiteralModuleLoads: readonly string[];
  readonly stringLiterals: readonly string[];
  readonly propertyNames: readonly string[];
}

function inspectBundleAst(code: string, filename: string): BundleAstSummary {
  const sourceFile = ts.createSourceFile(
    filename,
    code,
    ts.ScriptTarget.ES2022,
    false,
    ts.ScriptKind.JS,
  );
  const staticImports: string[] = [];
  const dynamicImports: string[] = [];
  const requireCalls: string[] = [];
  const nonLiteralModuleLoads: string[] = [];
  const stringLiterals: string[] = [];
  const propertyNames: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      staticImports.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      staticImports.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const firstArg = node.arguments[0];
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          dynamicImports.push(firstArg.text);
        } else {
          nonLiteralModuleLoads.push('import(non-literal)');
        }
      } else if (ts.isIdentifier(expr) && expr.text === 'require') {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          requireCalls.push(firstArg.text);
        } else {
          nonLiteralModuleLoads.push('require(non-literal)');
        }
      } else if (
        (ts.isIdentifier(expr) && expr.text === 'createRequire') ||
        (ts.isPropertyAccessExpression(expr) &&
          (expr.name.text === 'createRequire' || expr.name.text === 'getBuiltinModule'))
      ) {
        nonLiteralModuleLoads.push('createRequire/getBuiltinModule');
      } else if (firstArg && ts.isStringLiteralLike(firstArg) && firstArg.text === 'node:sqlite') {
        requireCalls.push(firstArg.text);
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      propertyNames.push(node.name.text);
    } else if (ts.isStringLiteralLike(node)) {
      stringLiterals.push(node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      stringLiterals.push(node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return {
    staticImports,
    dynamicImports,
    requireCalls,
    nonLiteralModuleLoads,
    stringLiterals,
    propertyNames,
  };
}

function normalizePosix(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function assertMetafileInputs(
  label: string,
  metafile: Metafile,
  forbiddenPackageDirs: readonly string[],
  allowNodeModules: boolean,
): void {
  for (const rawInput of Object.keys(metafile.inputs)) {
    const input = normalizePosix(rawInput);
    if (!allowNodeModules && /(?:^|\/)node_modules\//.test(input)) {
      throw new Error(`[build:${label}] 服务端静包禁止打入 node_modules：${input}`);
    }
    for (const pkgDir of forbiddenPackageDirs) {
      if (input.includes(`packages/${pkgDir}/`)) {
        throw new Error(`[build:${label}] 违反包隔离，禁止包含 packages/${pkgDir}/：${input}`);
      }
    }
  }
}

export function assertNodeBundleIsolation(
  label: 'run-mcp.mjs' | 'run-sidecar.mjs',
  metafile: Metafile,
  code: string,
  options: {
    readonly forbiddenPackages: readonly string[];
    readonly requiredInputs?: readonly string[];
    readonly forbidAllSqlite: boolean;
    readonly forbidStaticSqlite: boolean;
  },
): void {
  assertMetafileInputs(label, metafile, options.forbiddenPackages, false);

  if (options.requiredInputs && options.requiredInputs.length > 0) {
    const emittedOutputs = Object.values(metafile.outputs);
    const contributedInputs = emittedOutputs.flatMap((out) =>
      Object.entries(out.inputs)
        .filter(([, meta]) => meta.bytesInOutput > 0)
        .map(([rawPath]) => normalizePosix(rawPath)),
    );
    for (const required of options.requiredInputs) {
      if (!contributedInputs.some((input) => input.endsWith(required))) {
        throw new Error(`[build:${label}] 缺少必需编入且实际产出代码的模块（bytesInOutput > 0）：${required}`);
      }
    }
  }

  const metaExternalImports = Object.values(metafile.outputs)
    .flatMap((out) => out.imports)
    .filter((imp) => imp.external)
    .map((imp) => imp.path);

  const ast = inspectBundleAst(code, label);
  const allExternal = new Set([
    ...metaExternalImports,
    ...ast.staticImports,
    ...ast.dynamicImports,
    ...ast.requireCalls,
  ]);

  for (const spec of allExternal) {
    if (!spec.startsWith('node:')) {
      throw new Error(`[build:${label}] 外部依赖仅允许 node:*，发现非法外部引用：${spec}`);
    }
  }

  if (options.forbidAllSqlite) {
    if (
      allExternal.has('node:sqlite') ||
      ast.stringLiterals.some((text) => text === 'node:sqlite' || text.includes('node:sqlite'))
    ) {
      throw new Error(`[build:${label}] 严禁任何 node:sqlite 引用（含静态与动态）。`);
    }
  }

  const metaSyncSqlite = Object.values(metafile.outputs)
    .flatMap((out) => out.imports)
    .some(
      (imp) =>
        imp.external &&
        imp.path === 'node:sqlite' &&
        (imp.kind === 'import-statement' || imp.kind === 'require-call'),
    );

  if (
    options.forbidStaticSqlite &&
    (ast.staticImports.includes('node:sqlite') ||
      ast.requireCalls.includes('node:sqlite') ||
      metaSyncSqlite)
  ) {
    throw new Error(
      `[build:${label}] 严禁静态导入或同步 require('node:sqlite')，必须使用动态 await import('node:sqlite')。`,
    );
  }

  if (ast.nonLiteralModuleLoads.length > 0) {
    throw new Error(
      `[build:${label}] 严禁不可静态判定的模块加载表达式：${[...new Set(ast.nonLiteralModuleLoads)].join(', ')}。`,
    );
  }
}

function assertBoardHtmlIsolation(html: string, jsCode: string, metafile: Metafile): void {
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BOARD_HTML_BYTES) {
    throw new Error(
      `[build:board.html] 体积超限：${byteLength} bytes >= ${MAX_BOARD_HTML_BYTES} bytes (10 MiB)。`,
    );
  }

  assertMetafileInputs('board.html', metafile, ['platform', 'store', 'drivers', 'sidecar', 'mcp'], true);

  const ast = inspectBundleAst(jsCode, 'board.bundle.js');
  const allImports = [...ast.staticImports, ...ast.dynamicImports];
  for (const spec of allImports) {
    if (spec.startsWith('node:')) {
      throw new Error(`[build:board.html] 浏览器看板严禁导入 node:*：${spec}`);
    }
  }

  if (ast.propertyNames.includes('innerHTML')) {
    throw new Error('[build:board.html] 浏览器看板 AST 检测到非法属性访问：innerHTML。');
  }

  const forbiddenTokens = ['node:', 'innerHTML', ...HOST_ONLY_TOOL_NAMES];
  for (const token of forbiddenTokens) {
    if (html.includes(token)) {
      throw new Error(`[build:board.html] 浏览器看板产物包含禁用令牌：${token}`);
    }
  }
}

function escapeInlineScript(jsCode: string): string {
  return jsCode.replace(/<\/script/gi, '<\\/script');
}

function buildBoardHtmlDocument(profile: PluginProfile, cssText: string, jsCode: string): string {
  const identity = resolvePluginIdentity(profile);
  const safeJs = escapeInlineScript(jsCode);
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${identity.displayName} v${OVERSEER_VERSION}</title>`,
    `  <style>\n${cssText.trim()}\n  </style>`,
    '</head>',
    '<body>',
    `  <main id="ovsr-board-root" data-profile="${profile}" data-resource-uri="${identity.boardResourceUri}"></main>`,
    `  <script type="module">\n${safeJs}\n  </script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export async function buildAll(options: BuildOptions = {}): Promise<BuildArtifacts> {
  const profile: PluginProfile = options.profile ?? 'next';
  const outDir = path.resolve(options.outDir ?? REPO_ROOT);
  const runtimeDir = path.join(outDir, 'runtime');
  const distDir = path.join(outDir, 'dist');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const mcpBundlePath = path.join(runtimeDir, 'run-mcp.mjs');
  const sidecarBundlePath = path.join(runtimeDir, 'run-sidecar.mjs');
  const boardHtmlPath = path.join(distDir, 'board.html');

  const commonNodeBuild = {
    bundle: true as const,
    format: 'esm' as const,
    platform: 'node' as const,
    target: 'node22',
    metafile: true as const,
    external: ['node:*'],
    define: {
      __OVSR_BUILD_PROFILE__: JSON.stringify(profile),
      __OVSR_BUILD_MODE__: JSON.stringify('bundle'),
    },
  };

  const mcpResult = await esbuild.build({
    ...commonNodeBuild,
    entryPoints: [path.join(REPO_ROOT, 'packages', 'mcp', 'src', 'bin.ts')],
    outfile: mcpBundlePath,
  });
  const mcpCode = fs.readFileSync(mcpBundlePath, 'utf8');
  assertNodeBundleIsolation('run-mcp.mjs', mcpResult.metafile, mcpCode, {
    forbiddenPackages: ['store', 'drivers', 'sidecar', 'ui'],
    requiredInputs: ['packages/mcp/src/peer-server.ts'],
    forbidAllSqlite: true,
    forbidStaticSqlite: true,
  });

  const sidecarResult = await esbuild.build({
    ...commonNodeBuild,
    entryPoints: [path.join(REPO_ROOT, 'packages', 'sidecar', 'src', 'bin.ts')],
    outfile: sidecarBundlePath,
  });
  const sidecarCode = fs.readFileSync(sidecarBundlePath, 'utf8');
  assertNodeBundleIsolation('run-sidecar.mjs', sidecarResult.metafile, sidecarCode, {
    forbiddenPackages: ['mcp', 'ui'],
    requiredInputs: [
      'packages/drivers/src/agy-acp.ts',
      'packages/drivers/src/worktrees.ts',
      'packages/drivers/src/source-context.ts',
    ],
    forbidAllSqlite: false,
    forbidStaticSqlite: true,
  });

  const uiResult = await esbuild.build({
    entryPoints: [path.join(REPO_ROOT, 'packages', 'ui', 'src', 'boot.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
    metafile: true,
    define: {
      __OVSR_BUILD_PROFILE__: JSON.stringify(profile),
    },
  });

  const uiJsOutput = uiResult.outputFiles[0];
  if (!uiJsOutput) {
    throw new Error('[build:board.html] esbuild 未生成浏览器脚本输出。');
  }
  const cssText = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'ui', 'src', 'board.css'), 'utf8');
  const boardHtml = buildBoardHtmlDocument(profile, cssText, uiJsOutput.text);
  assertBoardHtmlIsolation(boardHtml, uiJsOutput.text, uiResult.metafile);
  fs.writeFileSync(boardHtmlPath, boardHtml, 'utf8');

  return {
    profile,
    mcpBundlePath,
    sidecarBundlePath,
    boardHtmlPath,
    mcpBytes: Buffer.byteLength(mcpCode, 'utf8'),
    sidecarBytes: Buffer.byteLength(sidecarCode, 'utf8'),
    boardHtmlBytes: Buffer.byteLength(boardHtml, 'utf8'),
  };
}

function parseCliOptions(argv: readonly string[]): BuildOptions {
  let profile: PluginProfile = 'next';
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile' && i + 1 < argv.length) {
      const value = argv[i + 1];
      if (!isPluginProfile(value)) {
        throw new Error(`无效的 --profile 值：${String(value)}`);
      }
      profile = value;
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!isPluginProfile(value)) {
        throw new Error(`无效的 --profile 值：${value}`);
      }
      profile = value;
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    }
  }

  return { profile, outDir };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const options = parseCliOptions(process.argv.slice(2));
  const result = await buildAll(options);
  console.log(
    `[build] profile=${result.profile} | run-mcp.mjs=${result.mcpBytes}B | run-sidecar.mjs=${result.sidecarBytes}B | board.html=${result.boardHtmlBytes}B`,
  );
}
