// scripts/ast-security.ts — 构建门禁与架构守卫共用的 TypeScript AST 安全扫描与文件容量统计内核

import ts from 'typescript';

export const FORBIDDEN_DOM_HTML_APIS = Object.freeze([
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'dangerouslySetInnerHTML',
] as const);

export const FORBIDDEN_LOADER_NAMES: ReadonlySet<string> = new Set([
  'createRequire',
  'getBuiltinModule',
]);

export interface ExtractedSpecifier {
  readonly specifier: string;
  readonly kind: 'static' | 'dynamic' | 'require' | 'type-import';
}

export interface ScanModuleSecurityOptions {
  readonly scriptKind?: ts.ScriptKind;
  readonly forbiddenDomHtmlApis?: readonly string[];
  readonly hostOnlyToolNames?: readonly string[];
}

export interface ModuleSecurityAstResult {
  readonly specifiers: readonly ExtractedSpecifier[];
  readonly staticImports: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly requireCalls: readonly string[];
  readonly nonLiteralModuleLoads: readonly string[];
  readonly forbiddenDomHtmlApis: readonly string[];
  readonly foundHostToolTokens: readonly string[];
  readonly stringLiterals: readonly string[];
  readonly propertyNames: readonly string[];
  readonly hasSetInterval: boolean;
  readonly hasMountRootLookup: boolean;
}

export interface FileCapacityHint {
  readonly file: string;
  readonly lines: number;
  readonly maxLines: number;
  readonly warnLines: number;
  readonly remaining: number;
  readonly level: 'ok' | 'near_limit' | 'over_limit';
}

export function resolveTsScriptKind(filename: string): ts.ScriptKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** 精确统计源码文件行数（空文件为 0 行，兼容 LF 与 CRLF）。 */
export function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

/** 计算单文件非阻塞容量提示（供变更前预检快速查看剩余行数余量）。 */
export function inspectFileCapacity(
  relFile: string,
  content: string,
  options: { readonly maxLines?: number; readonly warnLines?: number } = {},
): FileCapacityHint {
  const maxLines = options.maxLines ?? 800;
  const warnLines = options.warnLines ?? 700;
  const lines = countFileLines(content);
  const remaining = maxLines - lines;
  const level = lines > maxLines ? 'over_limit' : lines >= warnLines ? 'near_limit' : 'ok';
  return { file: relFile, lines, maxLines, warnLines, remaining, level };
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

export function extractStaticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return evaluateStaticStringExpression(name.expression);
  }
  return null;
}

/**
 * 单源 TypeScript AST 安全扫描内核（同时服务 scripts/build-guards.ts 与 tests/support/ts-ast.ts）：
 * - 统一提取静态/动态/require/ImportTypeNode 依赖；
 * - 统一拦截全部 5 类 createRequire/getBuiltinModule 绕过形态（命名导入/别名导入、解构、下标计算访问、属性访问、直接调用）及非字面量 import()/require()；
 * - 统一检测禁用 DOM HTML 注入 API、主持工具令牌、setInterval 与 #overseer-root 查找。
 */
export function scanModuleSecurityAst(
  code: string,
  filename: string,
  options: ScanModuleSecurityOptions = {},
): ModuleSecurityAstResult {
  const scriptKind = options.scriptKind ?? resolveTsScriptKind(filename);
  const forbiddenApis = options.forbiddenDomHtmlApis ?? [];
  const forbiddenApiSet = new Set(forbiddenApis);
  const hostOnlyToolNames = options.hostOnlyToolNames ?? [];

  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ES2022, false, scriptKind);
  const specifiers: ExtractedSpecifier[] = [];
  const staticImports: string[] = [];
  const dynamicImports: string[] = [];
  const requireCalls: string[] = [];
  const nonLiteralModuleLoads: string[] = [];
  const forbiddenDomHtmlSet = new Set<string>();
  const hostToolSet = new Set<string>();
  const stringLiterals: string[] = [];
  const propertyNames: string[] = [];
  let hasSetInterval = false;
  let hasMountRootLookup = false;

  const checkExactDomApi = (name: string | null | undefined): void => {
    if (name && forbiddenApiSet.has(name)) {
      forbiddenDomHtmlSet.add(name);
    }
  };
  const checkContainsDomApi = (text: string): void => {
    for (const api of forbiddenApis) {
      if (text.includes(api)) {
        forbiddenDomHtmlSet.add(api);
      }
    }
  };
  const checkHostTools = (text: string): void => {
    for (const toolName of hostOnlyToolNames) {
      if (text.includes(toolName)) {
        hostToolSet.add(toolName);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specText = node.moduleSpecifier.text;
      specifiers.push({ specifier: specText, kind: 'static' });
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
      const specText = node.moduleSpecifier.text;
      specifiers.push({ specifier: specText, kind: 'static' });
      staticImports.push(specText);
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        specifiers.push({ specifier: node.argument.literal.text, kind: 'type-import' });
      }
    } else if (ts.isBindingElement(node)) {
      const propName = node.propertyName
        ? extractStaticPropertyName(node.propertyName)
        : ts.isIdentifier(node.name)
          ? node.name.text
          : null;
      if (propName && FORBIDDEN_LOADER_NAMES.has(propName)) {
        nonLiteralModuleLoads.push(`destructure:${propName}`);
      }
      checkExactDomApi(propName);
      if (ts.isIdentifier(node.name)) {
        checkExactDomApi(node.name.text);
      }
    } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const evaluated = evaluateStaticStringExpression(node.argumentExpression);
      if (evaluated && FORBIDDEN_LOADER_NAMES.has(evaluated)) {
        nonLiteralModuleLoads.push(`access:${evaluated}`);
      }
      checkExactDomApi(evaluated);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const firstArg = node.arguments[0];
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          specifiers.push({ specifier: firstArg.text, kind: 'dynamic' });
          dynamicImports.push(firstArg.text);
        } else {
          nonLiteralModuleLoads.push('import(non-literal)');
        }
      } else if (ts.isIdentifier(expr) && expr.text === 'require') {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          specifiers.push({ specifier: firstArg.text, kind: 'require' });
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
        specifiers.push({ specifier: firstArg.text, kind: 'require' });
        requireCalls.push(firstArg.text);
      }

      if (
        (ts.isIdentifier(expr) && expr.text === 'setInterval') ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'setInterval')
      ) {
        hasSetInterval = true;
      }
      if (
        ts.isPropertyAccessExpression(expr) &&
        (expr.name.text === 'getElementById' || expr.name.text === 'querySelector') &&
        firstArg &&
        ts.isStringLiteralLike(firstArg) &&
        firstArg.text.includes('overseer-root')
      ) {
        hasMountRootLookup = true;
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      propertyNames.push(node.name.text);
      if (FORBIDDEN_LOADER_NAMES.has(node.name.text)) {
        nonLiteralModuleLoads.push(`property:${node.name.text}`);
      }
      checkExactDomApi(node.name.text);
    } else if (ts.isJsxAttribute(node)) {
      const attrName = ts.isIdentifier(node.name)
        ? node.name.text
        : `${node.name.namespace.text}:${node.name.name.text}`;
      checkExactDomApi(attrName);
    } else if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      checkExactDomApi(extractStaticPropertyName(node.name));
    } else if (ts.isIdentifier(node)) {
      checkExactDomApi(node.text);
      checkHostTools(node.text);
    } else if (
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
      ts.isTemplateExpression(node)
    ) {
      const evaluated = evaluateStaticStringExpression(node);
      if (evaluated !== null) {
        checkContainsDomApi(evaluated);
        checkHostTools(evaluated);
      }
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      stringLiterals.push(node.text);
      checkContainsDomApi(node.text);
      checkHostTools(node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    specifiers,
    staticImports,
    dynamicImports,
    requireCalls,
    nonLiteralModuleLoads,
    forbiddenDomHtmlApis: [...forbiddenDomHtmlSet].sort(),
    foundHostToolTokens: [...hostToolSet].sort(),
    stringLiterals,
    propertyNames,
    hasSetInterval,
    hasMountRootLookup,
  };
}

/** 基于单源 AST 扫描内核检测源码中的禁用 DOM HTML 注入 API。 */
export function findForbiddenDomHtmlApisInAst(
  code: string,
  filename: string,
  forbiddenApis: readonly string[] = FORBIDDEN_DOM_HTML_APIS,
): string[] {
  return [...scanModuleSecurityAst(code, filename, { forbiddenDomHtmlApis: forbiddenApis }).forbiddenDomHtmlApis];
}
