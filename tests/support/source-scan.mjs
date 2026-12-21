// 源码静态扫描公共工具：剥离注释并提取静态 import/export 与动态 import() 的模块说明符。

export function stripComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
}

// 静态 import/export 匹配：
// - 前置边界 (?:^|[;\r\n}]) 不进入 keyword 捕获组，避免连续导入（`import a from 'x'; import b from 'y'`）被前导分号误标为非静态；
// - 副作用导入 `import 'x'` 与 `from` 导入分支互斥且限制 clause 字符集，避免副作用导入吞掉下一条普通导入。
const STATIC_MODULE_RE = /(?:^|[;\r\n}])[ \t]*(?:(import)\s*['"]([^'"]+)['"]|(import|export)\s+((?:\{[^}]*\}|(?!\b(?:import|export)\b)[^'"`;=(){}])+?\bfrom\s*)['"]([^'"]+)['"])/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

export function extractModuleSpecifiers(source) {
  const clean = stripComments(source);
  const specs = [];
  for (const m of clean.matchAll(STATIC_MODULE_RE)) {
    const keyword = m[1] ?? m[3];
    const spec = m[2] ?? m[5];
    specs.push({
      spec,
      kind: keyword,
      isStaticImport: keyword === 'import',
      isStatic: true,
    });
  }
  for (const m of clean.matchAll(DYNAMIC_IMPORT_RE)) {
    specs.push({
      spec: m[1],
      kind: 'dynamic',
      isStaticImport: false,
      isStatic: false,
    });
  }
  return specs;
}
