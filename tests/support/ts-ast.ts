// tests/support/ts-ast.ts — 可复用 TypeScript AST 扫描、源码枚举、行数统计、导入解析与有向环检测工具

import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import {
  countFileLines,
  inspectFileCapacity,
  scanModuleSecurityAst,
  type ExtractedSpecifier,
  type FileCapacityHint,
} from '../../scripts/ast-security.ts';

export { countFileLines, inspectFileCapacity, type ExtractedSpecifier, type FileCapacityHint };

export interface SourceViolation {
  readonly file: string;
  readonly rule: string;
  readonly detail: string;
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

/**
 * 基于单源 AST 安全扫描内核静态扫描单份 .ts/.tsx 文件：
 * - 提取静态 import/export、ImportTypeNode、动态 import() 与同步 require()；
 * - 统一拦截全部 5 类 createRequire/getBuiltinModule 绕过形态及非字面量 import()/require()；
 * - 检测受禁 DOM HTML 注入 API、主持工具令牌、非入口 setInterval 与 #overseer-root 查找。
 */
export function inspectTsFileAst(
  filePath: string,
  content: string,
  options: InspectTsFileOptions = {},
): SourceFileAstInspection {
  const ast = scanModuleSecurityAst(content, filePath, options);
  return {
    specifiers: ast.specifiers,
    nonLiteralModuleLoads: ast.nonLiteralModuleLoads,
    forbiddenDomHtmlApis: ast.forbiddenDomHtmlApis,
    foundHostToolTokens: ast.foundHostToolTokens,
    hasSetInterval: ast.hasSetInterval,
    hasMountRootLookup: ast.hasMountRootLookup,
  };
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
