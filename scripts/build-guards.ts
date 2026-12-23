// scripts/build-guards.ts — 静态包 metafile / AST / HTML 结构与语法门禁断言

import vm from 'node:vm';
import type { Metafile } from 'esbuild';
import ts from 'typescript';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';

export const MAX_BOARD_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_RUNTIME_BUNDLE_BYTES = 16 * 1024 * 1024; // 16 MiB

export const RUNTIME_REQUIRED_TOKENS = Object.freeze([
  'PLATFORM_UNSUPPORTED',
  'WORKER_CONTEXT',
  'NODE_UNSUPPORTED',
  'SQLITE_UNAVAILABLE',
  '--plugin-root=',
  '--plugin-data=',
] as const);

export const RUNTIME_FORBIDDEN_TOKENS = Object.freeze([
  'repo-root.json',
  'DEV_LOCATOR_MISSING',
] as const);

export const FORBIDDEN_DOM_HTML_APIS = Object.freeze([
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
] as const);

interface BundleAstSummary {
  readonly staticImports: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly requireCalls: readonly string[];
  readonly nonLiteralModuleLoads: readonly string[];
  readonly stringLiterals: readonly string[];
  readonly propertyNames: readonly string[];
}

export function normalizePosix(filePath: string): string {
  return filePath.replaceAll('\\', '/');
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

  const FORBIDDEN_LOADER_NAMES = new Set(['createRequire', 'getBuiltinModule']);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specText = node.moduleSpecifier.text;
      staticImports.push(specText);
      const namedBindings = node.importClause?.namedBindings;
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const elem of namedBindings.elements) {
          const importedName = elem.propertyName?.text ?? elem.name.text;
          if (FORBIDDEN_LOADER_NAMES.has(importedName)) {
            nonLiteralModuleLoads.push(`import:${importedName}`);
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      staticImports.push(node.moduleSpecifier.text);
    } else if (ts.isBindingElement(node)) {
      const propName =
        node.propertyName && ts.isIdentifier(node.propertyName)
          ? node.propertyName.text
          : node.propertyName && ts.isStringLiteralLike(node.propertyName)
            ? node.propertyName.text
            : ts.isIdentifier(node.name)
              ? node.name.text
              : '';
      if (FORBIDDEN_LOADER_NAMES.has(propName)) {
        nonLiteralModuleLoads.push(`destructure:${propName}`);
      }
    } else if (ts.isElementAccessExpression(node)) {
      if (
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        FORBIDDEN_LOADER_NAMES.has(node.argumentExpression.text)
      ) {
        nonLiteralModuleLoads.push(`access:${node.argumentExpression.text}`);
      }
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
        (ts.isIdentifier(expr) && FORBIDDEN_LOADER_NAMES.has(expr.text)) ||
        (ts.isPropertyAccessExpression(expr) && FORBIDDEN_LOADER_NAMES.has(expr.name.text))
      ) {
        nonLiteralModuleLoads.push('createRequire/getBuiltinModule');
      } else if (firstArg && ts.isStringLiteralLike(firstArg) && firstArg.text === 'node:sqlite') {
        requireCalls.push(firstArg.text);
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      propertyNames.push(node.name.text);
      if (FORBIDDEN_LOADER_NAMES.has(node.name.text)) {
        nonLiteralModuleLoads.push(`property:${node.name.text}`);
      }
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

export function assertRuntimeBundleCodeAst(
  label: 'run-mcp.mjs' | 'run-sidecar.mjs',
  code: string,
  options: {
    readonly forbidAllSqlite: boolean;
    readonly forbidStaticSqlite: boolean;
    readonly maxBytes?: number;
    readonly requiredTokens?: readonly string[];
    readonly forbiddenTokens?: readonly string[];
    readonly extraExternalImports?: readonly string[];
    readonly metaSyncSqlite?: boolean;
  },
): void {
  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes <= 0) {
    throw new Error(`[build:${label}] 产物为空文件。`);
  }
  if (options.maxBytes !== undefined && bytes >= options.maxBytes) {
    throw new Error(`[build:${label}] 体积超限：${bytes} bytes >= ${options.maxBytes} bytes。`);
  }

  const ast = inspectBundleAst(code, label);
  const allExternal = new Set([
    ...(options.extraExternalImports ?? []),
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

  if (
    options.forbidStaticSqlite &&
    (ast.staticImports.includes('node:sqlite') ||
      ast.requireCalls.includes('node:sqlite') ||
      options.metaSyncSqlite === true)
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

  for (const forbidden of options.forbiddenTokens ?? []) {
    if (code.includes(forbidden)) {
      throw new Error(`[build:${label}] 产物包含禁用令牌：${forbidden}`);
    }
  }
  for (const required of options.requiredTokens ?? []) {
    if (!code.includes(required)) {
      throw new Error(`[build:${label}] 产物缺少必需启动诊断或参数标识：${required}`);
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
    readonly maxBytes?: number;
    readonly requiredTokens?: readonly string[];
    readonly forbiddenTokens?: readonly string[];
  },
): void {
  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes <= 0) {
    throw new Error(`[build:${label}] 产物为空文件。`);
  }
  if (options.maxBytes !== undefined && bytes >= options.maxBytes) {
    throw new Error(`[build:${label}] 体积超限：${bytes} bytes >= ${options.maxBytes} bytes。`);
  }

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
        throw new Error(
          `[build:${label}] 缺少必需编入且实际产出代码的模块（bytesInOutput > 0）：${required}`,
        );
      }
    }
  }

  const metaExternalImports = Object.values(metafile.outputs)
    .flatMap((out) => out.imports)
    .filter((imp) => imp.external)
    .map((imp) => imp.path);

  const metaSyncSqlite = Object.values(metafile.outputs)
    .flatMap((out) => out.imports)
    .some(
      (imp) =>
        imp.external &&
        imp.path === 'node:sqlite' &&
        (imp.kind === 'import-statement' || imp.kind === 'require-call'),
    );

  assertRuntimeBundleCodeAst(label, code, {
    forbidAllSqlite: options.forbidAllSqlite,
    forbidStaticSqlite: options.forbidStaticSqlite,
    maxBytes: options.maxBytes,
    requiredTokens: options.requiredTokens,
    forbiddenTokens: options.forbiddenTokens,
    extraExternalImports: metaExternalImports,
    metaSyncSqlite,
  });
}

export function assertBoardHtmlIsolation(
  html: string,
  jsCode: string,
  cssText: string,
  metafile: Metafile,
): void {
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength <= 0 || byteLength >= MAX_BOARD_HTML_BYTES) {
    throw new Error(
      `[build:board.html] 体积非法：${byteLength} bytes（要求 0 < bytes < ${MAX_BOARD_HTML_BYTES}）。`,
    );
  }

  const headPrefix = Buffer.from(html, 'utf8').subarray(0, 1024).toString('utf8');
  if (!/<meta\s+charset=["']?utf-8["']?\s*\/?>/i.test(headPrefix)) {
    throw new Error('[build:board.html] 前 1024 B 内缺少 UTF-8 字符集声明。');
  }

  const styleMatches = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  if (styleMatches.length !== 1 || (styleMatches[0]?.[1]?.trim().length ?? 0) === 0) {
    throw new Error(
      `[build:board.html] 必须恰好包含 1 个非空 <style> 标签（实得 ${styleMatches.length}）。`,
    );
  }
  if (scriptMatches.length !== 1 || (scriptMatches[0]?.[1]?.trim().length ?? 0) === 0) {
    throw new Error(
      `[build:board.html] 必须恰好包含 1 个非空 <script> 标签（实得 ${scriptMatches.length}）。`,
    );
  }

  const embeddedCss = styleMatches[0]![1]!;
  const embeddedJs = scriptMatches[0]![1]!;
  if (/<\/style/i.test(embeddedCss)) {
    throw new Error('[build:board.html] 内联样式包含裸 </style 闭合序列。');
  }
  if (/<\/script/i.test(embeddedJs) || /<\/style/i.test(embeddedJs)) {
    throw new Error('[build:board.html] 内联脚本包含裸 </script 或 </style 闭合序列。');
  }
  if (embeddedJs.includes('<!--')) {
    throw new Error('[build:board.html] 内联脚本严禁包含 HTML 注释起始序列 <!-- 。');
  }

  if (!html.includes('id="overseer-root"')) {
    throw new Error('[build:board.html] 缺少挂载点 #overseer-root。');
  }
  if (!embeddedJs.includes('overseer-root') || !embeddedJs.includes('overseer_board_list')) {
    throw new Error('[build:board.html] 内联脚本缺少 overseer-root 或 overseer_board_list。');
  }
  if (cssText.includes('.ov-salon-')) {
    throw new Error('[build:board.html] board.css 严禁包含 .ov-salon- 遗留选择器。');
  }

  try {
    new vm.Script(embeddedJs, { filename: 'dist/board.html#inline-script' });
  } catch (err) {
    throw new Error(
      `[build:board.html] 内联脚本语法校验失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  assertMetafileInputs(
    'board.html',
    metafile,
    ['platform', 'store', 'drivers', 'sidecar', 'mcp'],
    true,
  );

  const ast = inspectBundleAst(jsCode, 'board.bundle.js');
  for (const spec of [...ast.staticImports, ...ast.dynamicImports]) {
    if (spec.startsWith('node:')) {
      throw new Error(`[build:board.html] 浏览器看板严禁导入 node:*：${spec}`);
    }
  }
  for (const badApi of FORBIDDEN_DOM_HTML_APIS) {
    if (ast.propertyNames.includes(badApi)) {
      throw new Error(`[build:board.html] 浏览器看板 AST 检测到非法 DOM HTML API：${badApi}。`);
    }
  }

  const forbiddenTokens = ['node:', ...FORBIDDEN_DOM_HTML_APIS, ...HOST_ONLY_TOOL_NAMES];
  for (const token of forbiddenTokens) {
    if (html.includes(token)) {
      throw new Error(`[build:board.html] 浏览器看板产物包含禁用令牌：${token}`);
    }
  }
}
