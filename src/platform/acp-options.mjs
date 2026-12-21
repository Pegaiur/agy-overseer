// 通用 ACP configOptions 解析辅助模块（平台层，中立于具体驱动；零导入、零 Node 内置依赖、零副作用）。

/**
 * 在 ACP configOptions 数组中按 id 或 category 查找配置项（keys 支持单字符串或候选键数组）。
 */
export function findConfigOption(configOptions, keys) {
  if (!Array.isArray(configOptions)) return null;
  const keyList = Array.isArray(keys) ? keys : [keys];
  for (const key of keyList) {
    if (typeof key !== 'string' || key.length === 0) continue;
    const hit = configOptions.find((o) => o?.id === key || o?.category === key);
    if (hit) return hit;
  }
  return null;
}

/**
 * 展平 ACP configOption.options（兼容分组选项嵌套结构）。
 */
export function flattenOptionChoices(option) {
  const flat = [];
  for (const item of option?.options || []) {
    if (Array.isArray(item?.options)) flat.push(...item.options);
    else if (item && typeof item === 'object') flat.push(item);
  }
  return flat;
}
