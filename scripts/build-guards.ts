// scripts/build-guards.ts — 静态包 metafile / AST / HTML 结构与语法门禁断言

import fs from 'node:fs';
import path from 'node:path';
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
  'dangerouslySetInnerHTML',
] as const);

/** 最终 dist/board.html 中强禁的 DOM HTML API（实测 react-dom 生产运行时不含 outerHTML/insertAdjacentHTML）。 */
export const FORBIDDEN_FINAL_HTML_DOM_APIS = Object.freeze([
  'outerHTML',
  'insertAdjacentHTML',
] as const);

/** 允许打入 dist/board.html 的第三方 node_modules 包白名单（其余一律拒收）。 */
export const ALLOWED_BOARD_THIRD_PARTY_PACKAGES: ReadonlySet<string> = new Set([
  'react',
  'react-dom',
  'scheduler',
  '@modelcontextprotocol/ext-apps',
  '@modelcontextprotocol/sdk',
  'zod',
  'zod-to-json-schema',
]);

/** 仅允许 react-dom 内部包含 React 自身的 innerHTML / dangerouslySetInnerHTML 路径。 */
const HTML_API_EXEMPT_THIRD_PARTY_PACKAGES: ReadonlySet<string> = new Set(['react-dom']);

export interface AssertBoardHtmlIsolationOptions {
  readonly repoRoot?: string;
  readonly readSource?: (inputPath: string) => string;
}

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

const NODE_BUILTIN_SPECIFIER_RE = /^node:[a-z0-9_/-]*$/i;

/** 校验浏览器脚本 AST 中严禁出现任何 node:* 内置模块导入、require、非字面量动态加载或字符串/模板字面量（规避 JS 对象属性名 `{ node: x }` 误报）。 */
export function assertBrowserScriptHasNoNodeBuiltins(jsCode: string, filename = 'board.bundle.js'): void {
  const ast = inspectBundleAst(jsCode, filename);
  for (const spec of [...ast.staticImports, ...ast.dynamicImports, ...ast.requireCalls]) {
    if (spec.startsWith('node:')) {
      throw new Error(`[build:board.html] 浏览器看板严禁导入 node:*：${spec}`);
    }
  }
  if (ast.nonLiteralModuleLoads.length > 0) {
    throw new Error(
      `[build:board.html] 浏览器看板严禁不可静态判定的模块加载表达式：${[...new Set(ast.nonLiteralModuleLoads)].join(', ')}。`,
    );
  }
  for (const lit of ast.stringLiterals) {
    if (NODE_BUILTIN_SPECIFIER_RE.test(lit.trim()) || /(?:^|[\s"'`(])node:[a-z0-9_/-]*/i.test(lit)) {
      throw new Error(`[build:board.html] 浏览器看板脚本包含禁用 node:* 模块令牌：${lit}`);
    }
  }
}

/** 按完整路径段从 esbuild metafile 输入路径解析最后一个 node_modules 下的第三方包名（兼容 pnpm `.pnpm/.../node_modules/<pkg>/...` 与常规布局）。 */
export function extractNodeModulePackageName(rawInput: string): string | null {
  const segments = normalizePosix(rawInput).split('/');
  const lastIdx = segments.lastIndexOf('node_modules');
  if (lastIdx === -1 || lastIdx + 1 >= segments.length) return null;
  const first = segments[lastIdx + 1];
  if (!first) return null;
  if (first.startsWith('@')) {
    const second = segments[lastIdx + 2];
    if (!second) return null;
    return `${first}/${second}`;
  }
  return first;
}

/** 对编译期可确定的静态字符串拼接/括号/模板字面量求值，防止 `['inner' + 'HTML']` 绕过 AST 门禁。 */
export function evaluateStaticStringExpression(expr: ts.Expression): string | null {
  if (ts.isParenthesizedExpression(expr)) {
    return evaluateStaticStringExpression(expr.expression);
  }
  if (ts.isStringLiteralLike(expr)) {
    return expr.text;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evaluateStaticStringExpression(expr.left);
    const right = evaluateStaticStringExpression(expr.right);
    return left !== null && right !== null ? left + right : null;
  }
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      const part = evaluateStaticStringExpression(span.expression);
      if (part === null) return null;
      out += part + span.literal.text;
    }
    return out;
  }
  return null;
}

function resolveScriptKind(filename: string): ts.ScriptKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function extractPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return evaluateStaticStringExpression(name.expression);
  }
  return null;
}

/**
 * 基于 TypeScript AST 扫描源码（支持 .ts/.tsx/.js/.jsx）中的禁用 DOM HTML 注入 API：
 * 覆盖属性访问、下标访问（['innerHTML']）、JSX 属性（dangerouslySetInnerHTML）、对象键、解构、标识符与字符串/模板字面量。
 */
export function findForbiddenDomHtmlApisInAst(
  code: string,
  filename: string,
  forbiddenApis: readonly string[] = FORBIDDEN_DOM_HTML_APIS,
): string[] {
  const sf = ts.createSourceFile(
    filename,
    code,
    ts.ScriptTarget.ES2022,
    false,
    resolveScriptKind(filename),
  );
  const forbiddenSet = new Set(forbiddenApis);
  const found = new Set<string>();

  const checkExact = (name: string | null | undefined): void => {
    if (name && forbiddenSet.has(name)) {
      found.add(name);
    }
  };
  const checkContains = (text: string): void => {
    for (const api of forbiddenApis) {
      if (text.includes(api)) {
        found.add(api);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      checkExact(node.name.text);
    } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      checkExact(evaluateStaticStringExpression(node.argumentExpression));
    } else if (ts.isJsxAttribute(node)) {
      const attrName = ts.isIdentifier(node.name)
        ? node.name.text
        : `${node.name.namespace.text}:${node.name.name.text}`;
      checkExact(attrName);
    } else if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      checkExact(extractPropertyNameText(node.name));
    } else if (ts.isBindingElement(node)) {
      if (node.propertyName) {
        checkExact(extractPropertyNameText(node.propertyName));
      }
      if (ts.isIdentifier(node.name)) {
        checkExact(node.name.text);
      }
    } else if (ts.isIdentifier(node)) {
      checkExact(node.text);
    } else if (
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
      ts.isTemplateExpression(node)
    ) {
      const evaluated = evaluateStaticStringExpression(node);
      if (evaluated !== null) {
        checkContains(evaluated);
      }
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      checkContains(node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return [...found].sort();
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
  options: AssertBoardHtmlIsolationOptions = {},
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

  const repoRoot = options.repoRoot ?? process.cwd();
  const readSource =
    options.readSource ??
    ((rawInput: string): string => {
      const absPath = path.isAbsolute(rawInput) ? rawInput : path.resolve(repoRoot, rawInput);
      return fs.readFileSync(absPath, 'utf8');
    });

  for (const rawInput of Object.keys(metafile.inputs)) {
    const input = normalizePosix(rawInput);

    // 1. 严禁打入 React 等第三方开发版运行时（*.development.js / *.development.mjs / *.development.cjs）
    if (/\.development\.[cm]?js$/i.test(input) || input.toLowerCase().includes('.development.js')) {
      throw new Error(`[build:board.html] 禁止打入第三方开发版运行时：${input}`);
    }

    const thirdPartyPkg = extractNodeModulePackageName(input);
    const isCodeFile = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i.test(input);

    if (thirdPartyPkg !== null) {
      // 2. 第三方 node_modules 来源白名单
      if (!ALLOWED_BOARD_THIRD_PARTY_PACKAGES.has(thirdPartyPkg)) {
        throw new Error(
          `[build:board.html] 禁止打入未授权第三方依赖 ${thirdPartyPkg}：${input}`,
        );
      }
      if (!isCodeFile) continue;

      const sourceCode = readSource(rawInput);
      const apisToForbid = HTML_API_EXEMPT_THIRD_PARTY_PACKAGES.has(thirdPartyPkg)
        ? FORBIDDEN_FINAL_HTML_DOM_APIS
        : FORBIDDEN_DOM_HTML_APIS;
      const thirdPartyHits = findForbiddenDomHtmlApisInAst(sourceCode, input, apisToForbid);
      if (thirdPartyHits.length > 0) {
        throw new Error(
          `[build:board.html] 第三方包 ${thirdPartyPkg}（${input}）包含受禁 DOM HTML API：${thirdPartyHits.join(', ')}。`,
        );
      }
      continue;
    }

    // 3. 自有源码（非 node_modules/）AST 全覆盖严禁 DOM HTML 注入 API
    if (!isCodeFile) continue;
    const ownSource = readSource(rawInput);
    const ownHits = findForbiddenDomHtmlApisInAst(ownSource, input, FORBIDDEN_DOM_HTML_APIS);
    if (ownHits.length > 0) {
      throw new Error(
        `[build:board.html] 自有源码 ${input} 严禁使用危险 DOM HTML API：${ownHits.join(', ')}。`,
      );
    }
  }

  assertBrowserScriptHasNoNodeBuiltins(jsCode, 'board.bundle.js');
  const ast = inspectBundleAst(jsCode, 'board.bundle.js');
  for (const badApi of FORBIDDEN_FINAL_HTML_DOM_APIS) {
    if (ast.propertyNames.includes(badApi)) {
      throw new Error(`[build:board.html] 浏览器看板 AST 检测到非法 DOM HTML API：${badApi}。`);
    }
  }

  const forbiddenTokens = [...FORBIDDEN_FINAL_HTML_DOM_APIS, ...HOST_ONLY_TOOL_NAMES];
  for (const token of forbiddenTokens) {
    if (html.includes(token)) {
      throw new Error(`[build:board.html] 浏览器看板产物包含禁用令牌：${token}`);
    }
  }
}
