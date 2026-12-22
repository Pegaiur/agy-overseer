// Codex config.toml 顶层 CODEX_CLI_PATH 提取器（纯 JS，克制子集：兼容 BOM、注释、引号键、多行三引号串、跨行数组与多行 inline table）。

const TOML_CONTROL_ESCAPES = Object.freeze({
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
});

function decodeTomlBasicString(text, startIdx, { allowControlEscapes = false } = {}) {
  let value = '';
  for (let i = startIdx + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      return { value, closeIdx: i };
    }
    if (ch !== '\\') {
      value += ch;
      continue;
    }
    if (i + 1 >= text.length) return null;
    const esc = text[i + 1];
    i += 1;
    if (esc === '\\' || esc === '"') {
      value += esc;
    } else if (allowControlEscapes && Object.hasOwn(TOML_CONTROL_ESCAPES, esc)) {
      value += TOML_CONTROL_ESCAPES[esc];
    } else if (esc === 'u' || esc === 'U') {
      const hexLen = esc === 'u' ? 4 : 8;
      const hex = text.slice(i + 1, i + 1 + hexLen);
      if (hex.length !== hexLen || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
      value += String.fromCodePoint(codePoint);
      i += hexLen;
    } else {
      return null;
    }
  }
  return null;
}

function parseTomlSingleLineString(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return null;
  // 拒绝多行字符串 '''...''' / """..."""
  if (trimmed.length >= 3 && trimmed[1] === quote && trimmed[2] === quote) return null;

  let value = '';
  let closeIdx = -1;
  if (quote === "'") {
    closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx < 0) return null;
    value = trimmed.slice(1, closeIdx);
  } else {
    const decoded = decodeTomlBasicString(trimmed, 0, { allowControlEscapes: true });
    if (!decoded) return null;
    value = decoded.value;
    closeIdx = decoded.closeIdx;
  }

  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) return null;
  if (!value.trim() || /[\r\n\0]/.test(value)) return null;
  return value.trim();
}

function findClosingTripleQuote(text, startIdx, quote) {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (quote === '"' && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      let count = 1;
      while (i + count < text.length && text[i + count] === quote) {
        count += 1;
      }
      if (count >= 3) {
        return i + count;
      }
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

function skipTomlHorizontalWs(text, idx) {
  let i = idx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function skipTomlLine(text, idx) {
  let i = idx;
  while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
  if (i < text.length && text[i] === '\r') i += 1;
  if (i < text.length && text[i] === '\n') i += 1;
  return i;
}

function parseTomlTopLevelAssignment(line, targetKeyLower) {
  let i = skipTomlHorizontalWs(line, 0);
  if (i >= line.length) return null;
  let key = '';
  const ch = line[i];
  if (ch === "'") {
    const closeIdx = line.indexOf("'", i + 1);
    if (closeIdx < 0) return null;
    key = line.slice(i + 1, closeIdx);
    i = closeIdx + 1;
  } else if (ch === '"') {
    const decoded = decodeTomlBasicString(line, i, { allowControlEscapes: false });
    if (!decoded) return null;
    key = decoded.value;
    i = decoded.closeIdx + 1;
  } else {
    const start = i;
    while (i < line.length && /[A-Za-z0-9_-]/.test(line[i])) i += 1;
    if (i === start) return null;
    key = line.slice(start, i);
  }
  i = skipTomlHorizontalWs(line, i);
  if (line[i] !== '=' || key.toLowerCase() !== targetKeyLower) return null;
  return line.slice(i + 1);
}

function skipTomlStatement(text, startIdx) {
  let i = startIdx;
  let arrayDepth = 0;
  let braceDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    const inComposite = arrayDepth > 0 || braceDepth > 0;
    if (ch === '#') {
      if (!inComposite) {
        return skipTomlLine(text, i);
      }
      i = skipTomlLine(text, i);
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (!inComposite) {
        return skipTomlLine(text, i);
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (text[i + 1] === ch && text[i + 2] === ch) {
        const end = findClosingTripleQuote(text, i + 3, ch);
        if (end < 0) return text.length;
        i = end;
        continue;
      }
      i += 1;
      while (i < text.length) {
        const sc = text[i];
        if (ch === '"' && sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === ch) {
          i += 1;
          break;
        }
        if (sc === '\r' || sc === '\n') {
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      arrayDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']' && arrayDepth > 0) {
      arrayDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return text.length;
}

/**
 * 从 Codex config.toml 提取顶层 CODEX_CLI_PATH 单行字符串值（遇到任意 [table] 即停止，跳过多行串/数组/inline table）。
 */
export function parseCodexCliPathFromConfigToml(content) {
  if (typeof content !== 'string' || !content) return null;
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  let i = 0;
  while (i < text.length) {
    i = skipTomlHorizontalWs(text, i);
    if (i >= text.length) break;
    const ch = text[i];
    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      i = skipTomlLine(text, i);
      continue;
    }
    // 仅读取顶层 CODEX_CLI_PATH，进入任意 [table] 后停止，避免误读嵌套 env
    if (ch === '[') break;

    const lineEnd = text.indexOf('\n', i);
    const crIdx = text.indexOf('\r', i);
    let eol = text.length;
    if (lineEnd >= 0 && lineEnd < eol) eol = lineEnd;
    if (crIdx >= 0 && crIdx < eol) eol = crIdx;
    const line = text.slice(i, eol).trim();
    const rawAssigned = parseTomlTopLevelAssignment(line, 'codex_cli_path');
    if (rawAssigned !== null) {
      return parseTomlSingleLineString(rawAssigned);
    }
    // 完整跳过当前顶层语句（兼容带引号键、多行字符串、跨行数组与多行 inline table）
    i = skipTomlStatement(text, i);
  }
  return null;
}
