// tests/unit/shared/_schema.mjs — 轻量纯 JS Schema 分支匹配辅助（零 Node 内置依赖，供跨平台共享契约单测复用）。

export function matchesObjectSchema(branch, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const props = branch.properties || {};
  const required = branch.required || [];
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) return false;
  }
  if (branch.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!Object.hasOwn(props, key)) return false;
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    const prop = props[key];
    if (!prop) continue;
    if (Object.hasOwn(prop, 'const') && value !== prop.const) return false;
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) return false;
    if (prop.type === 'string') {
      if (typeof value !== 'string') return false;
      if (typeof prop.pattern === 'string' && !new RegExp(prop.pattern).test(value)) return false;
    }
    if (prop.type === 'array') {
      if (!Array.isArray(value)) return false;
      if (prop.minItems !== undefined && value.length < prop.minItems) return false;
      if (prop.maxItems !== undefined && value.length > prop.maxItems) return false;
    }
    if (prop.type === 'integer' && !Number.isSafeInteger(value)) return false;
    if (prop.type === 'boolean' && typeof value !== 'boolean') return false;
  }
  if (branch.if) {
    const sub = matchesObjectSchema(branch.if, obj) ? branch.then : branch.else;
    if (sub && !matchesObjectSchema(sub, obj)) return false;
  }
  return true;
}

export function matchingBranchIndexes(branches, obj) {
  return branches.map((b, i) => (matchesObjectSchema(b, obj) ? i : -1)).filter((i) => i >= 0);
}
