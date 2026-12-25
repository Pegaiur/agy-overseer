// tests/support/ts-ast.ts — 可复用 TypeScript AST 扫描、源码枚举、行数统计、导入解析与有向环检测工具

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface SourceViolation {
  readonly file: string;
  readonly rule: string;
  readonly detail: string;
}

export interface ExtractedSpecifier {
  readonly specifier: string;
  readonly kind: 'static' | 'dynamic' | 'require' | 'type-import';
}

export interface InspectTsFileOptions {
  readonly scriptKind?: ts.ScriptKind;
  readonly forbiddenDomHtmlApis?: readonly string[];
  readonly hostOnlyToolNames?: readonly string[];
}

export interface SourceFileAstInspection {
  readonly specifiers: readonly ExtractedSpecifier[];
  readonly nonLiteralModuleLoads: readonly string[];
  readonly forbiddenDomHtmlApis: readonly string[];
  readonly foundHostToolTokens: readonly string[];
  readonly hasSetInterval: boolean;
  readonly hasMountRootLookup: boolean;
}

const DEFAULT_SKIP_DIRS = new Set(['node_modules', 'dist', 'runtime']);

/** 提取外部或工作区包根名（支持 @scope/name 与普通裸包）。 */
export function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

/** 精确统计源码文件行数（空文件为 0 行，兼容 LF 与 CRLF）。 */
export function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

/** 递归收集目录下指定后缀的源码文件（默认仅 .ts，可在后续批次扩展 ['.ts', '.tsx']）。 */
export function collectSourceFiles(
  dirPath: string,
  extensions: readonly string[] = ['.ts'],
): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (DEFAULT_SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full, extensions));
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files.sort();
}

/** 基于 POSIX 相对文件路径解析相对导入目标。 */
export function resolveRelativePosix(relFile: string, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(relFile), specifier));
}

function resolveDefaultScriptKind(filePath: string): ts.ScriptKind {
  return filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/**
 * 基于 TypeScript Compiler API 静态扫描单份 .ts/.tsx 文件：
 * - 提取静态 import/export、ImportTypeNode、动态 import() 与同步 require()；
 * - 拦截不可静态判定的动态加载表达式（non-literal import/require、createRequire/getBuiltinModule）；
 * - 检测受禁 DOM HTML 注入 API、主持工具令牌、非入口 setInterval 与 #overseer-root 查找。
 */
export function inspectTsFileAst(
  filePath: string,
  content: string,
  options: InspectTsFileOptions = {},
): SourceFileAstInspection {
  const scriptKind = options.scriptKind ?? resolveDefaultScriptKind(filePath);
  const forbiddenApis = options.forbiddenDomHtmlApis ?? [];
  const hostOnlyToolNames = options.hostOnlyToolNames ?? [];

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, false, scriptKind);
  const specifiers: ExtractedSpecifier[] = [];
  const nonLiteralModuleLoads: string[] = [];
  const forbiddenDomHtmlSet = new Set<string>();
  const hostToolSet = new Set<string>();
  let hasSetInterval = false;
  let hasMountRootLookup = false;

  const checkHostTools = (text: string): void => {
    for (const toolName of hostOnlyToolNames) {
      if (text.includes(toolName)) {
        hostToolSet.add(toolName);
      }
    }
  };
  const checkForbiddenHtmlApi = (text: string): void => {
    for (const api of forbiddenApis) {
      if (text.includes(api)) {
        forbiddenDomHtmlSet.add(api);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push({ specifier: node.moduleSpecifier.text, kind: 'static' });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push({ specifier: node.moduleSpecifier.text, kind: 'static' });
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        specifiers.push({ specifier: node.argument.literal.text, kind: 'type-import' });
      }
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const firstArg = node.arguments[0];
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          specifiers.push({ specifier: firstArg.text, kind: 'dynamic' });
        } else {
          nonLiteralModuleLoads.push('import(non-literal)');
        }
      } else if (ts.isIdentifier(expr) && expr.text === 'require') {
        if (firstArg && ts.isStringLiteralLike(firstArg)) {
          specifiers.push({ specifier: firstArg.text, kind: 'require' });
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
        specifiers.push({ specifier: firstArg.text, kind: 'require' });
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
      if (forbiddenApis.includes(node.name.text)) {
        forbiddenDomHtmlSet.add(node.name.text);
      }
    } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const evaluated = evaluateStaticStringExpression(node.argumentExpression);
      if (evaluated && forbiddenApis.includes(evaluated)) {
        forbiddenDomHtmlSet.add(evaluated);
      }
    } else if (ts.isJsxAttribute(node)) {
      const attrName = ts.isIdentifier(node.name)
        ? node.name.text
        : `${node.name.namespace.text}:${node.name.name.text}`;
      if (forbiddenApis.includes(attrName)) {
        forbiddenDomHtmlSet.add(attrName);
      }
    } else if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const propText = extractStaticPropertyName(node.name);
      if (propText && forbiddenApis.includes(propText)) {
        forbiddenDomHtmlSet.add(propText);
      }
    } else if (ts.isBindingElement(node)) {
      if (node.propertyName) {
        const propText = extractStaticPropertyName(node.propertyName);
        if (propText && forbiddenApis.includes(propText)) {
          forbiddenDomHtmlSet.add(propText);
        }
      }
      if (ts.isIdentifier(node.name) && forbiddenApis.includes(node.name.text)) {
        forbiddenDomHtmlSet.add(node.name.text);
      }
    } else if (ts.isIdentifier(node)) {
      if (forbiddenApis.includes(node.text)) {
        forbiddenDomHtmlSet.add(node.text);
      }
      checkHostTools(node.text);
    } else if (
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
      ts.isTemplateExpression(node)
    ) {
      const evaluated = evaluateStaticStringExpression(node);
      if (evaluated !== null) {
        checkForbiddenHtmlApi(evaluated);
        checkHostTools(evaluated);
      }
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      checkForbiddenHtmlApi(node.text);
      checkHostTools(node.text);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    specifiers,
    nonLiteralModuleLoads,
    forbiddenDomHtmlApis: [...forbiddenDomHtmlSet],
    foundHostToolTokens: [...hostToolSet],
    hasSetInterval,
    hasMountRootLookup,
  };
}

function evaluateStaticStringExpression(expr: ts.Expression): string | null {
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

function extractStaticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return evaluateStaticStringExpression(name.expression);
  }
  return null;
}

/** 通用有向图 DFS 环检测，返回按发现顺序排列的闭合环路径列表。 */
export function detectImportCycles(
  graph: ReadonlyMap<string, readonly string[]>,
): readonly (readonly string[])[] {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const cycles: Array<readonly string[]> = [];

  const dfs = (node: string): void => {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        const startIdx = stack.indexOf(next);
        cycles.push([...stack.slice(startIdx), next]);
      } else if (!nextState) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 'visited');
  };

  for (const node of [...graph.keys()].sort()) {
    if (!state.has(node)) dfs(node);
  }
  return cycles;
}

/** 校验源码相对导入后缀（默认仅允许 .ts，非代码静态资产 .json/.css 放行）。 */
export function validateRelativeExtensions(
  relFile: string,
  specifiers: readonly ExtractedSpecifier[],
  allowedCodeExtensions: readonly string[] = ['.ts'],
): SourceViolation[] {
  const violations: SourceViolation[] = [];
  for (const item of specifiers) {
    const spec = item.specifier;
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    const ext = path.posix.extname(spec);
    if (ext === '.json' || ext === '.css') continue;
    if (!allowedCodeExtensions.includes(ext)) {
      violations.push({
        file: relFile,
        rule: 'relative-ts-extension',
        detail: `相对导入必须显式使用 ${allowedCodeExtensions.join('/')} 后缀：${spec}`,
      });
    }
  }
  return violations;
}

/** 校验单文件行数上限（默认硬上限 800 行）。 */
export function validateMaxFileLines(
  relFile: string,
  content: string,
  maxLines = 800,
): SourceViolation[] {
  const lines = countFileLines(content);
  if (lines > maxLines) {
    return [
      {
        file: relFile,
        rule: 'max-file-lines',
        detail: `文件行数 ${lines} 超过硬上限 ${maxLines} 行。`,
      },
    ];
  }
  return [];
}

/** 从文件映射构建内部相对导入有向图（仅保留目标位于集合内的边）。 */
export function buildRelativeImportGraph(
  files: ReadonlyMap<string, string>,
  options: InspectTsFileOptions = {},
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const [relFile, content] of files.entries()) {
    const ast = inspectTsFileAst(relFile, content, options);
    const deps: string[] = [];
    for (const item of ast.specifiers) {
      if (!item.specifier.startsWith('./') && !item.specifier.startsWith('../')) continue;
      const target = resolveRelativePosix(relFile, item.specifier);
      if (files.has(target)) deps.push(target);
    }
    graph.set(relFile, deps);
  }
  return graph;
}
