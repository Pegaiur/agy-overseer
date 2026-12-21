// 纯浏览器安全 Markdown 渲染器：零外部依赖、纯 DOM 节点构建、单调游标防 ReDoS、有界节点与溢出降级。

const MAX_DOC_CHARS = 65_536;
const MAX_DOC_LINES = 1_200;
const MAX_DOC_NODES = 2_000;

const MAX_PREVIEW_CHARS = 2_048;
const MAX_PREVIEW_LINES = 32;
const MAX_PREVIEW_NODES = 200;

const MAX_INLINE_DEPTH = 2;
const MAX_TICK_LEN = 8;
const MAX_PAREN_DEPTH = 4;
const MAX_LINK_LABEL_LEN = 512;
const MAX_LINK_TARGET_LEN = 1_024;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ESCAPABLE_PUNCT = new Set(['\\', '`', '*', '_', '~', '[', ']', '(', ')', '!', '#', '-']);

function createEl(doc, tag, className, budget) {
  budget.nodes += 1;
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

function appendText(parent, text, doc, budget) {
  if (!text) return;
  budget.nodes += 1;
  if (typeof doc.createTextNode === 'function') {
    parent.append(doc.createTextNode(text));
  } else {
    const span = doc.createElement('span');
    span.textContent = text;
    parent.append(span);
  }
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t';
}

/** 仅允许显式绝对 http:// 或 https:// 外链，拒绝控制字符、反斜杠与协议相对路径 //。 */
function parseSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\') || trimmed.startsWith('//')) {
    return null;
  }
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.host) {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

/** 仅用于预览区纯文本展示：从有效本地文件路径/URI 提取可读短文件名，拒绝 UNC 与控制字符。 */
function extractLocalFileShortName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const isLocalUri = /^file:\/\/\/[a-zA-Z]:\//.test(trimmed);
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isLocalUri && !isWinDrive) return null;

  let pathPart = trimmed;
  const hashIdx = pathPart.indexOf('#');
  if (hashIdx >= 0) pathPart = pathPart.slice(0, hashIdx);
  const queryIdx = pathPart.indexOf('?');
  if (queryIdx >= 0) pathPart = pathPart.slice(0, queryIdx);
  pathPart = pathPart.replace(/[\\/]+$/, '');

  const lastSlash = Math.max(pathPart.lastIndexOf('/'), pathPart.lastIndexOf('\\'));
  if (lastSlash < 0 || lastSlash === pathPart.length - 1) return null;
  const rawName = pathPart.slice(lastSlash + 1);
  if (!rawName) return null;
  try {
    const decoded = decodeURIComponent(rawName);
    if (decoded && !CONTROL_CHAR_RE.test(decoded)) return decoded;
  } catch {
    // 非法百分号编码保持原始短名
  }
  return rawName;
}

function isPathLikeLabel(label) {
  return (
    /^file:/i.test(label) ||
    /^[a-zA-Z]:[\\/]/.test(label) ||
    label.includes('/') ||
    label.includes('\\')
  );
}

function findClosingTicks(str, from, end, tickLen) {
  let j = from;
  while (j < end) {
    if (str[j] === '`') {
      let runEnd = j + 1;
      while (runEnd < end && str[runEnd] === '`') runEnd += 1;
      if (runEnd - j === tickLen) return j;
      j = runEnd;
    } else {
      j += 1;
    }
  }
  return -1;
}

function skipCodeSpanInSearch(str, pos, end) {
  let runEnd = pos + 1;
  while (runEnd < end && str[runEnd] === '`') runEnd += 1;
  const tickLen = runEnd - pos;
  if (tickLen > MAX_TICK_LEN) return runEnd;
  const closePos = findClosingTicks(str, runEnd, end, tickLen);
  return closePos >= 0 ? closePos + tickLen : runEnd;
}

function findDoubleDelimClose(str, from, end, ch) {
  let j = from;
  while (j + 1 < end) {
    const c = str[j];
    if (c === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (c === '`') {
      j = skipCodeSpanInSearch(str, j, end);
      continue;
    }
    if (c === ch && str[j + 1] === ch && j > from && !isWhitespace(str[j - 1])) {
      return j;
    }
    j += 1;
  }
  return -1;
}

function findSingleStarClose(str, from, end) {
  let j = from;
  while (j < end) {
    const c = str[j];
    if (c === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (c === '`') {
      j = skipCodeSpanInSearch(str, j, end);
      continue;
    }
    if (c === '*') {
      if (j + 1 < end && str[j + 1] === '*') {
        j += 2;
        continue;
      }
      if (j > from && !isWhitespace(str[j - 1])) {
        return j;
      }
    }
    j += 1;
  }
  return -1;
}

function makeInlineCtx() {
  return {
    unmatchedTicks: new Set(),
    noBold: false,
    noItalic: false,
    noStrike: false,
    noBracket: false,
  };
}

const BOLD_SPAN_SPEC = {
  delim: '**',
  tagName: 'strong',
  failFlag: 'noBold',
  findClose: (s, from, end) => findDoubleDelimClose(s, from, end, '*'),
};

const STRIKE_SPAN_SPEC = {
  delim: '~~',
  tagName: 'del',
  failFlag: 'noStrike',
  findClose: (s, from, end) => findDoubleDelimClose(s, from, end, '~'),
};

const ITALIC_SPAN_SPEC = {
  delim: '*',
  tagName: 'em',
  failFlag: 'noItalic',
  findClose: findSingleStarClose,
};

function renderInlineLabelOrText(str, labelStart, labelEnd, labelStr, targetStr, startIdx, io) {
  const trimmedLabel = labelStr.trim();
  if (trimmedLabel && io.depth < MAX_INLINE_DEPTH) {
    if (!io.canFit(1)) return io.abortAt(startIdx);
    io.flushPlain();
    const innerTrunc = parseInlineInto(
      io.parent,
      str,
      labelStart,
      labelEnd,
      { doc: io.doc, allowLinks: false, isPreview: io.isPreview, depth: io.depth + 1 },
      io.budget,
    );
    if (innerTrunc !== null) return innerTrunc === labelStart ? startIdx : innerTrunc;
    return null;
  }
  const rawFallback = trimmedLabel || targetStr;
  const fallbackText = io.isPreview ? rawFallback.replace(/[ \t]+/g, ' ') : rawFallback;
  if (fallbackText && !io.canFit(1)) return io.abortAt(startIdx);
  io.flushPlain();
  appendText(io.parent, fallbackText, io.doc, io.budget);
  return null;
}

function tryParseBracketToken(str, i, end, ctx, io) {
  const isImage = str[i] === '!';
  const bracketStart = isImage ? i + 1 : i;
  const labelLimit = Math.min(end, bracketStart + 1 + MAX_LINK_LABEL_LEN);
  let j = bracketStart + 1;
  let closeBracket = -1;
  let hitEnd = false;

  while (j < labelLimit) {
    const c = str[j];
    if (c === '\\' && j + 1 < labelLimit) {
      j += 2;
      continue;
    }
    if (c === '`') {
      j = skipCodeSpanInSearch(str, j, labelLimit);
      continue;
    }
    if (c === '[') {
      // 拒绝嵌套 '['，立即结束当前尝试以保持 O(N)
      break;
    }
    if (c === ']') {
      closeBracket = j;
      break;
    }
    j += 1;
  }
  if (closeBracket < 0 && j >= end) {
    hitEnd = true;
  }

  if (closeBracket < 0 || closeBracket + 1 >= end || str[closeBracket + 1] !== '(') {
    if (hitEnd) {
      ctx.noBracket = true;
    }
    io.appendPlain(str.slice(i, bracketStart + 1), i);
    return { nextIndex: bracketStart + 1 };
  }

  const targetStart = closeBracket + 2;
  const targetLimit = Math.min(end, targetStart + MAX_LINK_TARGET_LEN);
  let k = targetStart;
  let parenDepth = 0;
  let closeParen = -1;
  let overflowOrDeep = false;

  while (k < targetLimit) {
    const c = str[k];
    if (CONTROL_CHAR_RE.test(c)) {
      overflowOrDeep = true;
      break;
    }
    if (c === '(') {
      parenDepth += 1;
      if (parenDepth > MAX_PAREN_DEPTH) {
        overflowOrDeep = true;
        break;
      }
    } else if (c === ')') {
      if (parenDepth === 0) {
        closeParen = k;
        break;
      }
      parenDepth -= 1;
    }
    k += 1;
  }

  if (closeParen < 0) {
    // 未闭合、超深或超长：消费已扫描片段为纯文本，游标单调前进
    const consumeEnd = Math.min(end, Math.max(targetStart, k + (overflowOrDeep ? 1 : 0)));
    io.appendPlain(str.slice(i, consumeEnd), i);
    return { nextIndex: consumeEnd };
  }

  const labelStr = str.slice(bracketStart + 1, closeBracket);
  const targetStr = str.slice(targetStart, closeParen).trim();

  if (isImage) {
    // 严禁加载图片资源，仅输出纯文本替代说明
    const altText = labelStr.trim();
    if (altText) {
      if (!io.canFit(1)) return { truncAt: io.abortAt(i) };
      io.flushPlain();
      appendText(io.parent, io.isPreview ? altText.replace(/[ \t]+/g, ' ') : altText, io.doc, io.budget);
    } else if (!io.flushPlain()) {
      return { truncAt: io.getPlainStart() };
    }
    return { nextIndex: closeParen + 1 };
  }

  if (io.isPreview) {
    const localShort = extractLocalFileShortName(targetStr);
    if (localShort) {
      if (!io.canFit(2)) return { truncAt: io.abortAt(i) };
      io.flushPlain();
      const trimmedLabel = labelStr.trim();
      const display = !trimmedLabel || isPathLikeLabel(trimmedLabel) ? localShort : trimmedLabel;
      const fileSpan = createEl(io.doc, 'span', 'ov-md-file', io.budget);
      appendText(fileSpan, display.replace(/[ \t]+/g, ' '), io.doc, io.budget);
      io.parent.append(fileSpan);
      return { nextIndex: closeParen + 1 };
    }
    const innerTrunc = renderInlineLabelOrText(
      str,
      bracketStart + 1,
      closeBracket,
      labelStr,
      targetStr,
      i,
      io,
    );
    return innerTrunc !== null ? { truncAt: innerTrunc } : { nextIndex: closeParen + 1 };
  }

  const safeHref = io.allowLinks ? parseSafeHttpUrl(targetStr) : null;
  if (safeHref) {
    if (!io.canFit(2)) return { truncAt: io.abortAt(i) };
    io.flushPlain();
    const anchor = createEl(io.doc, 'a', 'ov-md-link', io.budget);
    anchor.setAttribute('href', safeHref);
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    let innerTrunc = null;
    if (labelStr.trim() && io.depth < MAX_INLINE_DEPTH) {
      innerTrunc = parseInlineInto(
        anchor,
        str,
        bracketStart + 1,
        closeBracket,
        { doc: io.doc, allowLinks: false, isPreview: false, depth: io.depth + 1 },
        io.budget,
      );
      if (innerTrunc === bracketStart + 1) {
        io.budget.nodes -= 1;
        return { truncAt: i };
      }
    } else {
      appendText(anchor, labelStr.trim() || safeHref, io.doc, io.budget);
    }
    io.parent.append(anchor);
    return innerTrunc !== null ? { truncAt: innerTrunc } : { nextIndex: closeParen + 1 };
  }

  // 详情区本地 file:、盘符、UNC、相对路径、codex: 及危险协议一律只输出普通文本
  const innerTrunc = renderInlineLabelOrText(
    str,
    bracketStart + 1,
    closeBracket,
    labelStr,
    targetStr,
    i,
    io,
  );
  return innerTrunc !== null ? { truncAt: innerTrunc } : { nextIndex: closeParen + 1 };
}

function parseDelimitedSpan(str, i, end, ctx, io, spec) {
  const delimLen = spec.delim.length;
  const innerStart = i + delimLen;
  if (innerStart < end && !isWhitespace(str[innerStart])) {
    const closePos = spec.findClose(str, innerStart, end);
    if (closePos > innerStart) {
      if (!io.canFit(2)) return { truncAt: io.abortAt(i) };
      io.flushPlain();
      const wrapEl = createEl(io.doc, spec.tagName, '', io.budget);
      const innerTrunc = parseInlineInto(
        wrapEl,
        str,
        innerStart,
        closePos,
        { doc: io.doc, allowLinks: io.allowLinks, isPreview: io.isPreview, depth: io.depth + 1 },
        io.budget,
      );
      if (innerTrunc === innerStart) {
        io.budget.nodes -= 1;
        return { truncAt: i };
      }
      io.parent.append(wrapEl);
      if (innerTrunc !== null) return { truncAt: innerTrunc };
      return { nextIndex: closePos + delimLen };
    }
    ctx[spec.failFlag] = true;
  }
  io.appendPlain(spec.delim, i);
  return { nextIndex: innerStart };
}

/**
 * 单调游标行内扫描器：严格线性推进，反引号优先，支持粗体（可含代码）、斜体、删除线与有界括号短链接。
 * 严格守住 budget.limit：若下一个 token 会越过节点上限，返回精确截停字符索引（相对于 str 起点），否则返回 null。
 */
function parseInlineInto(parent, str, start, end, opts, budget) {
  const { doc, allowLinks, isPreview, depth } = opts;
  const ctx = makeInlineCtx();
  let plain = '';
  let plainStart = start;
  let i = start;

  const appendPlain = (text, srcIndex) => {
    if (!text) return;
    if (!plain) plainStart = srcIndex;
    plain += text;
  };

  const flushPlain = () => {
    if (!plain) return true;
    if (budget.nodes + 1 > budget.limit) return false;
    appendText(parent, isPreview ? plain.replace(/[ \t]+/g, ' ') : plain, doc, budget);
    plain = '';
    return true;
  };

  const canFit = (extraNodes) => budget.nodes + (plain ? 1 : 0) + extraNodes <= budget.limit;
  const abortAt = (idx) => (flushPlain() ? idx : plainStart);
  const io = {
    parent,
    doc,
    allowLinks,
    isPreview,
    depth,
    budget,
    appendPlain,
    flushPlain,
    canFit,
    abortAt,
    getPlainStart: () => plainStart,
  };

  while (i < end) {
    if (budget.nodes >= budget.limit) {
      return abortAt(i);
    }

    const ch = str[i];

    // 1. 反斜杠转义（仅针对常见 Markdown 标点，不吞 Windows 盘符路径）
    if (ch === '\\' && i + 1 < end && ESCAPABLE_PUNCT.has(str[i + 1])) {
      appendPlain(str[i + 1], i);
      i += 2;
      continue;
    }

    // 2. 反引号行内代码（最高优先级）
    if (ch === '`') {
      let runEnd = i + 1;
      while (runEnd < end && str[runEnd] === '`') runEnd += 1;
      const tickLen = runEnd - i;
      if (tickLen <= MAX_TICK_LEN && !ctx.unmatchedTicks.has(tickLen)) {
        const closePos = findClosingTicks(str, runEnd, end, tickLen);
        if (closePos >= 0) {
          let codeText = str.slice(runEnd, closePos);
          if (
            codeText.length >= 2 &&
            codeText[0] === ' ' &&
            codeText[codeText.length - 1] === ' ' &&
            codeText.trim().length > 0
          ) {
            codeText = codeText.slice(1, -1);
          }
          const normalizedCode = isPreview ? codeText.replace(/[ \t]+/g, ' ') : codeText;
          if (!canFit(normalizedCode ? 2 : 1)) {
            return abortAt(i);
          }
          flushPlain();
          const codeEl = createEl(doc, 'code', 'ov-md-code-inline', budget);
          appendText(codeEl, normalizedCode, doc, budget);
          parent.append(codeEl);
          i = closePos + tickLen;
          continue;
        }
        ctx.unmatchedTicks.add(tickLen);
      }
      appendPlain(str.slice(i, runEnd), i);
      i = runEnd;
      continue;
    }

    // 3. 图片 ![alt](target) 与链接 [label](target)
    if (
      (ch === '[' || (ch === '!' && i + 1 < end && str[i + 1] === '[')) &&
      !ctx.noBracket
    ) {
      const res = tryParseBracketToken(str, i, end, ctx, io);
      if (res.truncAt !== undefined) return res.truncAt;
      i = res.nextIndex;
      continue;
    }

    // 4. 粗体 **...**（允许内部嵌套代码等行内语法）、5. 删除线 ~~...~~、6. 斜体 *...*
    if (depth < MAX_INLINE_DEPTH) {
      let spanSpec = null;
      if (ch === '*' && i + 1 < end && str[i + 1] === '*' && !ctx.noBold) {
        spanSpec = BOLD_SPAN_SPEC;
      } else if (ch === '~' && i + 1 < end && str[i + 1] === '~' && !ctx.noStrike) {
        spanSpec = STRIKE_SPAN_SPEC;
      } else if (ch === '*' && (i + 1 >= end || str[i + 1] !== '*') && !ctx.noItalic) {
        spanSpec = ITALIC_SPAN_SPEC;
      }
      if (spanSpec) {
        const res = parseDelimitedSpan(str, i, end, ctx, io, spanSpec);
        if (res.truncAt !== undefined) return res.truncAt;
        i = res.nextIndex;
        continue;
      }
    }

    appendPlain(ch, i);
    i += 1;
  }

  if (!flushPlain()) return plainStart;
  return null;
}

function skipLeadingSpaces(line, max = 3) {
  let idx = 0;
  while (idx < line.length && idx < max && line[idx] === ' ') idx += 1;
  return idx;
}

function matchFenceOpen(line) {
  const start = skipLeadingSpaces(line);
  const ch = line[start];
  if (ch !== '`' && ch !== '~') return null;
  let j = start;
  while (j < line.length && line[j] === ch) j += 1;
  const len = j - start;
  if (len < 3) return null;
  const info = line.slice(j);
  if (ch === '`' && info.includes('`')) return null;
  return { ch, len };
}

function isFenceClose(line, fence) {
  const start = skipLeadingSpaces(line);
  if (line[start] !== fence.ch) return false;
  let j = start;
  while (j < line.length && line[j] === fence.ch) j += 1;
  if (j - start < fence.len) return false;
  while (j < line.length) {
    if (!isWhitespace(line[j])) return false;
    j += 1;
  }
  return true;
}

function matchHeading(line) {
  const start = skipLeadingSpaces(line);
  if (line[start] !== '#') return null;
  let j = start;
  while (j < line.length && line[j] === '#') j += 1;
  const level = j - start;
  if (level < 1 || level > 4) return null;
  if (j < line.length && !isWhitespace(line[j])) return null;
  while (j < line.length && isWhitespace(line[j])) j += 1;
  let contentEnd = line.length;
  while (contentEnd > j && isWhitespace(line[contentEnd - 1])) contentEnd -= 1;
  // 去掉末尾对称闭合 #（仅当其前存在空白时）
  let trail = contentEnd;
  while (trail > j && line[trail - 1] === '#') trail -= 1;
  if (trail < contentEnd && (trail === j || isWhitespace(line[trail - 1]))) {
    contentEnd = trail;
    while (contentEnd > j && isWhitespace(line[contentEnd - 1])) contentEnd -= 1;
  }
  return { level, contentStart: j, contentEnd };
}

function isHorizontalRule(line) {
  const start = skipLeadingSpaces(line);
  const ch = line[start];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (let j = start; j < line.length; j += 1) {
    if (line[j] === ch) {
      count += 1;
    } else if (!isWhitespace(line[j])) {
      return false;
    }
  }
  return count >= 3;
}

function matchBlockquote(line) {
  const start = skipLeadingSpaces(line);
  if (line[start] !== '>') return null;
  let contentStart = start + 1;
  if (contentStart < line.length && line[contentStart] === ' ') contentStart += 1;
  return { contentStart };
}

function matchUnorderedListItem(line) {
  const start = skipLeadingSpaces(line);
  const ch = line[start];
  if (ch !== '-' && ch !== '*' && ch !== '+') return null;
  if (start + 1 >= line.length || !isWhitespace(line[start + 1])) return null;
  let contentStart = start + 1;
  while (contentStart < line.length && isWhitespace(line[contentStart])) contentStart += 1;
  return { contentStart };
}

function matchOrderedListItem(line) {
  const start = skipLeadingSpaces(line);
  let j = start;
  while (j < line.length && j - start < 9 && line[j] >= '0' && line[j] <= '9') j += 1;
  if (j === start) return null;
  if (j >= line.length || (line[j] !== '.' && line[j] !== ')')) return null;
  if (j + 1 >= line.length || !isWhitespace(line[j + 1])) return null;
  const startNumber = Number.parseInt(line.slice(start, j), 10);
  let contentStart = j + 1;
  while (contentStart < line.length && isWhitespace(line[contentStart])) contentStart += 1;
  return { contentStart, startNumber };
}

function safeSurrogateBoundary(text, index) {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff) {
    return index - 1;
  }
  return index;
}

/**
 * 渲染卡片摘要预览：纯行内内容、零交互元素、标题转行内粗体、本地文件链接取短名，配合 CSS 3 行裁切。
 */
export function renderPreviewMarkdown(doc, rawText) {
  const budget = { nodes: 0, limit: MAX_PREVIEW_NODES };
  const container = createEl(doc, 'p', 'ov-md-preview', budget);
  if (typeof rawText !== 'string' || rawText.length === 0) return container;

  const limitEnd = safeSurrogateBoundary(rawText, Math.min(rawText.length, MAX_PREVIEW_CHARS));
  const bounded = rawText.length > limitEnd ? rawText.slice(0, limitEnd) : rawText;
  let pos = 0;
  let lineCount = 0;
  let hasOutput = false;
  let inFence = null;

  while (pos < limitEnd && lineCount < MAX_PREVIEW_LINES && budget.nodes < budget.limit) {
    const nl = bounded.indexOf('\n', pos);
    const nextPos = nl >= 0 ? nl + 1 : limitEnd;
    let lineEnd = nl >= 0 ? nl : limitEnd;
    if (lineEnd > pos && bounded[lineEnd - 1] === '\r') lineEnd -= 1;
    const line = bounded.slice(pos, lineEnd);
    pos = nextPos;
    lineCount += 1;

    if (inFence) {
      if (isFenceClose(line, inFence)) {
        inFence = null;
        continue;
      }
      const trimmedCode = line.replace(/[ \t]+/g, ' ').trim();
      if (!trimmedCode) continue;
      if (budget.nodes + (hasOutput ? 2 : 1) > budget.limit) break;
      if (hasOutput) appendText(container, ' ', doc, budget);
      appendText(container, trimmedCode, doc, budget);
      hasOutput = true;
      continue;
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      inFence = fenceOpen;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || isHorizontalRule(line)) continue;

    const heading = matchHeading(line);
    if (heading) {
      const needNodes = (hasOutput ? 1 : 0) + (heading.contentEnd > heading.contentStart ? 2 : 1);
      if (budget.nodes + needNodes > budget.limit) break;
      if (hasOutput) appendText(container, ' ', doc, budget);
      const strong = createEl(doc, 'strong', '', budget);
      parseInlineInto(
        strong,
        line,
        heading.contentStart,
        heading.contentEnd,
        { doc, allowLinks: false, isPreview: true, depth: 1 },
        budget,
      );
      container.append(strong);
      hasOutput = true;
      continue;
    }

    let contentStart = 0;
    const quote = matchBlockquote(line);
    if (quote) {
      contentStart = quote.contentStart;
    } else {
      const ul = matchUnorderedListItem(line);
      if (ul) {
        contentStart = ul.contentStart;
      } else {
        const ol = matchOrderedListItem(line);
        if (ol) contentStart = ol.contentStart;
      }
    }

    while (contentStart < line.length && isWhitespace(line[contentStart])) contentStart += 1;
    let contentEnd = line.length;
    while (contentEnd > contentStart && isWhitespace(line[contentEnd - 1])) contentEnd -= 1;
    if (contentEnd <= contentStart) continue;

    if (budget.nodes + (hasOutput ? 2 : 1) > budget.limit) break;
    if (hasOutput) {
      appendText(container, ' ', doc, budget);
    }

    parseInlineInto(
      container,
      line,
      contentStart,
      contentEnd,
      { doc, allowLinks: false, isPreview: true, depth: 0 },
      budget,
    );
    hasOutput = true;
  }

  return container;
}

/**
 * 渲染详情区安全 Markdown 正文：支持段落、h1–h4、单层列表、引用、围栏代码与安全外链，超限时余文降级单一 <pre>。
 */
export function renderMarkdownDocument(doc, rawText) {
  const budget = { nodes: 0, limit: MAX_DOC_NODES };
  const root = createEl(doc, 'div', 'ov-md-doc', budget);
  if (typeof rawText !== 'string' || rawText.length === 0) return root;

  const textLen = rawText.length;
  // 先按字符上限划定有界前缀（预留 CRLF 2 字符）再向内找行尾，绝不全串扫描超长单行
  const boundedLimit = Math.min(textLen, MAX_DOC_CHARS + 2);
  const boundedText = textLen > boundedLimit ? rawText.slice(0, boundedLimit) : rawText;
  let pos = 0;
  let lineCount = 0;
  let overflowStart = null;

  let activeFence = null;
  let fenceLines = [];

  let activeListTag = null;
  let activeListEl = null;

  let activeQuoteEl = null;
  let activeQuoteP = null;

  let activeParaEl = null;

  const flushPara = () => {
    activeParaEl = null;
  };

  const flushList = () => {
    activeListTag = null;
    activeListEl = null;
  };

  const flushQuote = () => {
    activeQuoteEl = null;
    activeQuoteP = null;
  };

  const flushFence = () => {
    if (!activeFence) return;
    const pre = createEl(doc, 'pre', 'ov-md-code', budget);
    const code = createEl(doc, 'code', '', budget);
    appendText(code, fenceLines.join('\n'), doc, budget);
    pre.append(code);
    root.append(pre);
    activeFence = null;
    fenceLines = [];
  };

  const flushBlocks = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  while (pos < textLen) {
    // 行数、字符或节点任一有界阈值触顶：在当前安全行边界停止，剩余原文转交单一 <pre class="ov-md-overflow">
    if (lineCount >= MAX_DOC_LINES || pos >= MAX_DOC_CHARS || budget.nodes >= budget.limit) {
      flushFence();
      flushBlocks();
      overflowStart = pos;
      break;
    }

    const nl = boundedText.indexOf('\n', pos);
    let lineEnd;
    let nextPos;
    if (nl >= 0) {
      nextPos = nl + 1;
      lineEnd = nl;
      if (lineEnd > pos && boundedText[lineEnd - 1] === '\r') lineEnd -= 1;
    } else if (textLen > MAX_DOC_CHARS) {
      // 跨字符上限整行连同余文一并降级，不向后全串找换行
      flushFence();
      flushBlocks();
      overflowStart = pos;
      break;
    } else {
      nextPos = textLen;
      lineEnd = textLen;
      if (lineEnd > pos && boundedText[lineEnd - 1] === '\r') lineEnd -= 1;
    }

    if (lineEnd > MAX_DOC_CHARS) {
      flushFence();
      flushBlocks();
      overflowStart = pos;
      break;
    }

    const line = boundedText.slice(pos, lineEnd);
    const lineStart = pos;
    pos = nextPos;
    lineCount += 1;

    // 1. 围栏代码块内逐字保留
    if (activeFence) {
      if (isFenceClose(line, activeFence)) {
        flushFence();
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      if (budget.nodes + 3 > budget.limit) {
        flushBlocks();
        overflowStart = lineStart;
        break;
      }
      flushBlocks();
      activeFence = fenceOpen;
      fenceLines = [];
      continue;
    }

    // 2. 空行断开当前块
    if (line.trim().length === 0) {
      flushBlocks();
      continue;
    }

    // 3. 标题 h1–h4
    const heading = matchHeading(line);
    if (heading) {
      const needNodes = heading.contentEnd > heading.contentStart ? 2 : 1;
      if (budget.nodes + needNodes > budget.limit) {
        flushBlocks();
        overflowStart = lineStart;
        break;
      }
      flushBlocks();
      const hEl = createEl(doc, `h${heading.level}`, `ov-md-h${heading.level}`, budget);
      const truncAt = parseInlineInto(
        hEl,
        line,
        heading.contentStart,
        heading.contentEnd,
        { doc, allowLinks: true, isPreview: false, depth: 0 },
        budget,
      );
      if (truncAt === heading.contentStart) {
        budget.nodes -= 1;
        overflowStart = lineStart;
        break;
      }
      root.append(hEl);
      if (truncAt !== null) {
        overflowStart = safeSurrogateBoundary(rawText, lineStart + truncAt);
        break;
      }
      continue;
    }

    // 4. 水平分隔线（须在无序列表判定前检查）
    if (isHorizontalRule(line)) {
      if (budget.nodes + 1 > budget.limit) {
        flushBlocks();
        overflowStart = lineStart;
        break;
      }
      flushBlocks();
      root.append(createEl(doc, 'hr', 'ov-md-hr', budget));
      continue;
    }

    // 5. 引用块 >
    const quote = matchBlockquote(line);
    if (quote) {
      const qContent = line.slice(quote.contentStart);
      const hasQContent = qContent.trim().length > 0;
      const needNodes = (!activeQuoteEl ? 1 : 0) + (hasQContent ? 2 : 0);
      if (budget.nodes + needNodes > budget.limit) {
        flushBlocks();
        overflowStart = lineStart;
        break;
      }
      flushPara();
      flushList();
      if (!activeQuoteEl) {
        activeQuoteEl = createEl(doc, 'blockquote', 'ov-md-quote', budget);
        root.append(activeQuoteEl);
      }
      if (!hasQContent) {
        activeQuoteP = null;
        continue;
      }
      if (!activeQuoteP) {
        activeQuoteP = createEl(doc, 'p', 'ov-md-p', budget);
        activeQuoteEl.append(activeQuoteP);
      } else {
        activeQuoteP.append(createEl(doc, 'br', '', budget));
      }
      const truncAt = parseInlineInto(
        activeQuoteP,
        line,
        quote.contentStart,
        line.length,
        { doc, allowLinks: true, isPreview: false, depth: 0 },
        budget,
      );
      if (truncAt !== null) {
        overflowStart = safeSurrogateBoundary(rawText, lineStart + truncAt);
        break;
      }
      continue;
    }

    // 6. 单层无序/有序列表
    const ulItem = matchUnorderedListItem(line);
    const olItem = ulItem ? null : matchOrderedListItem(line);
    if (ulItem || olItem) {
      const tag = ulItem ? 'ul' : 'ol';
      const contentStart = ulItem ? ulItem.contentStart : olItem.contentStart;
      const needNodes = (activeListTag !== tag ? 1 : 0) + 1 + (contentStart < line.length ? 1 : 0);
      if (budget.nodes + needNodes > budget.limit) {
        flushBlocks();
        overflowStart = lineStart;
        break;
      }
      flushPara();
      flushQuote();
      if (activeListTag !== tag) {
        activeListTag = tag;
        activeListEl = createEl(doc, tag, 'ov-md-list', budget);
        if (tag === 'ol' && Number.isSafeInteger(olItem.startNumber) && olItem.startNumber !== 1) {
          activeListEl.setAttribute('start', String(olItem.startNumber));
        }
        root.append(activeListEl);
      }
      const li = createEl(doc, 'li', '', budget);
      const truncAt = parseInlineInto(
        li,
        line,
        contentStart,
        line.length,
        { doc, allowLinks: true, isPreview: false, depth: 0 },
        budget,
      );
      activeListEl.append(li);
      if (truncAt !== null) {
        overflowStart = safeSurrogateBoundary(rawText, lineStart + truncAt);
        break;
      }
      continue;
    }

    // 7. 普通段落（表格与复杂嵌套原样逐行保留可读断行）
    if (budget.nodes + 2 > budget.limit) {
      flushBlocks();
      overflowStart = lineStart;
      break;
    }
    flushList();
    flushQuote();
    if (!activeParaEl) {
      activeParaEl = createEl(doc, 'p', 'ov-md-p', budget);
      root.append(activeParaEl);
    } else {
      activeParaEl.append(createEl(doc, 'br', '', budget));
    }
    const truncAt = parseInlineInto(
      activeParaEl,
      line,
      0,
      line.length,
      { doc, allowLinks: true, isPreview: false, depth: 0 },
      budget,
    );
    if (truncAt !== null) {
      overflowStart = safeSurrogateBoundary(rawText, lineStart + truncAt);
      break;
    }
  }

  // 未闭合围栏代码延展到当前末尾
  flushFence();

  if (overflowStart !== null && overflowStart < textLen) {
    const overflowPre = doc.createElement('pre');
    overflowPre.className = 'ov-md-overflow';
    if (typeof doc.createTextNode === 'function') {
      overflowPre.append(doc.createTextNode(rawText.slice(overflowStart)));
    } else {
      overflowPre.textContent = rawText.slice(overflowStart);
    }
    root.append(overflowPre);
  }

  return root;
}
