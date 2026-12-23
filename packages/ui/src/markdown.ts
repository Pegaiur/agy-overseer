// packages/ui/src/markdown.ts — 零外部依赖安全纯 DOM Markdown 渲染（有界解析 + 溢出纯文本降级）

import { appendText, createEl, type UiDocumentLike, type UiElementLike } from './primitives.ts';

export const MARKDOWN_MAX_CHARS = 128 * 1024; // 128 KiB 字符安全上限
export const MARKDOWN_MAX_BLOCKS = 400;
export const MARKDOWN_MAX_INLINE_STEPS = 4_000;

const SAFE_LINK_PROTOCOL_RE = /^(?:https?:|mailto:)/i;

export interface MarkdownRenderOptions {
  readonly maxChars?: number;
  readonly maxBlocks?: number;
}

function isSafeLinkHref(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('#')) return true;
  return SAFE_LINK_PROTOCOL_RE.test(trimmed);
}

/** 有界行内解析：支持行内代码、粗体、斜体、删除线与安全协议链接，纯 DOM 构造。 */
function renderInlineInto(
  doc: UiDocumentLike,
  parent: UiElementLike,
  text: string,
  budget: { steps: number },
): void {
  let i = 0;
  let plain = '';

  const flushPlain = (): void => {
    if (plain.length > 0) {
      appendText(doc, parent, plain);
      plain = '';
    }
  };

  while (i < text.length) {
    budget.steps += 1;
    if (budget.steps > MARKDOWN_MAX_INLINE_STEPS) {
      plain += text.slice(i);
      break;
    }

    const ch = text[i]!;

    // 行内代码 `code`
    if (ch === '`') {
      const closeIdx = text.indexOf('`', i + 1);
      if (closeIdx > i + 1) {
        flushPlain();
        parent.appendChild(createEl(doc, 'code', { class: 'ov-md-code' }, text.slice(i + 1, closeIdx)));
        i = closeIdx + 1;
        continue;
      }
    }

    // 链接 [label](url)
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          flushPlain();
          if (isSafeLinkHref(url)) {
            const link = createEl(
              doc,
              'a',
              {
                class: 'ov-md-link',
                href: url,
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              label,
            );
            parent.appendChild(link);
          } else {
            // 危险协议（javascript:/data: 等）降级为纯文本
            appendText(doc, parent, label);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 粗体 **text**
    if (ch === '*' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('**', i + 2);
      if (closeIdx > i + 2) {
        flushPlain();
        const strong = createEl(doc, 'strong');
        renderInlineInto(doc, strong, text.slice(i + 2, closeIdx), budget);
        parent.appendChild(strong);
        i = closeIdx + 2;
        continue;
      }
    }

    // 删除线 ~~text~~
    if (ch === '~' && text[i + 1] === '~') {
      const closeIdx = text.indexOf('~~', i + 2);
      if (closeIdx > i + 2) {
        flushPlain();
        const del = createEl(doc, 'del');
        renderInlineInto(doc, del, text.slice(i + 2, closeIdx), budget);
        parent.appendChild(del);
        i = closeIdx + 2;
        continue;
      }
    }

    // 斜体 *text*
    if (ch === '*' && text[i + 1] !== '*') {
      const closeIdx = text.indexOf('*', i + 1);
      if (closeIdx > i + 1 && text[closeIdx - 1] !== ' ') {
        flushPlain();
        const em = createEl(doc, 'em');
        renderInlineInto(doc, em, text.slice(i + 1, closeIdx), budget);
        parent.appendChild(em);
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
}

function buildPlainFallback(doc: UiDocumentLike, source: string, reason: string): UiElementLike {
  const wrap = createEl(doc, 'div', {
    class: 'ov-markdown ov-md-fallback',
    'data-md-fallback': reason,
  });
  wrap.appendChild(createEl(doc, 'pre', { class: 'ov-md-plain' }, source));
  return wrap;
}

/**
 * 纯 DOM 安全渲染 Markdown：
 * - 零第三方库、零原始 HTML 字符串拼接；
 * - 超出最大字符数或最大块数立即降级为安全 <pre> 纯文本，绝不卡死主线程。
 */
export function renderSafeMarkdown(
  doc: UiDocumentLike,
  source: string,
  options: MarkdownRenderOptions = {},
): UiElementLike {
  const maxChars = options.maxChars ?? MARKDOWN_MAX_CHARS;
  const maxBlocks = options.maxBlocks ?? MARKDOWN_MAX_BLOCKS;
  const text = typeof source === 'string' ? source : '';

  if (text.length > maxChars) {
    return buildPlainFallback(doc, text, 'char_limit');
  }

  const container = createEl(doc, 'div', { class: 'ov-markdown' });
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const budget = { steps: 0 };
  let blocks = 0;
  let idx = 0;

  const checkBlockOverflow = (): boolean => {
    blocks += 1;
    return blocks > maxBlocks;
  };

  while (idx < lines.length) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      idx += 1;
      continue;
    }

    if (checkBlockOverflow()) {
      return buildPlainFallback(doc, text, 'block_limit');
    }

    // 围栏代码块 ```
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? '';
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length) {
        const cur = lines[idx]!;
        const curTrim = cur.trim();
        if (curTrim.startsWith(fenceChar.repeat(fenceLen)) && curTrim.replaceAll(fenceChar, '') === '') {
          idx += 1;
          break;
        }
        codeLines.push(cur);
        idx += 1;
      }
      const pre = createEl(doc, 'pre', { class: 'ov-md-pre' });
      pre.appendChild(
        createEl(
          doc,
          'code',
          lang ? { class: `ov-md-code-block lang-${lang}`, 'data-lang': lang } : { class: 'ov-md-code-block' },
          codeLines.join('\n'),
        ),
      );
      container.appendChild(pre);
      continue;
    }

    // 标题 #..######
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const heading = createEl(doc, `h${level}`, { class: `ov-md-h ov-md-h${level}` });
      renderInlineInto(doc, heading, headingMatch[2]!.trim(), budget);
      container.appendChild(heading);
      idx += 1;
      continue;
    }

    // 水平分割线
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      container.appendChild(createEl(doc, 'hr', { class: 'ov-md-hr' }));
      idx += 1;
      continue;
    }

    // 引用块 >
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (idx < lines.length && lines[idx]!.trim().startsWith('>')) {
        quoteLines.push(lines[idx]!.trim().replace(/^>\s?/, ''));
        idx += 1;
      }
      const bq = createEl(doc, 'blockquote', { class: 'ov-md-quote' });
      const p = createEl(doc, 'p');
      renderInlineInto(doc, p, quoteLines.join('\n'), budget);
      bq.appendChild(p);
      container.appendChild(bq);
      continue;
    }

    // 无序列表 - / * / +
    if (/^[-*+]\s+/.test(trimmed)) {
      const ul = createEl(doc, 'ul', { class: 'ov-md-list' });
      while (idx < lines.length && /^[-*+]\s+/.test(lines[idx]!.trim())) {
        const li = createEl(doc, 'li');
        renderInlineInto(doc, li, lines[idx]!.trim().replace(/^[-*+]\s+/, ''), budget);
        ul.appendChild(li);
        idx += 1;
      }
      container.appendChild(ul);
      continue;
    }

    // 有序列表 1.
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = createEl(doc, 'ol', { class: 'ov-md-list' });
      while (idx < lines.length && /^\d+\.\s+/.test(lines[idx]!.trim())) {
        const li = createEl(doc, 'li');
        renderInlineInto(doc, li, lines[idx]!.trim().replace(/^\d+\.\s+/, ''), budget);
        ol.appendChild(li);
        idx += 1;
      }
      container.appendChild(ol);
      continue;
    }

    // 普通段落（合并连续非空普通行）
    const paraLines: string[] = [];
    while (idx < lines.length) {
      const curTrim = lines[idx]!.trim();
      if (
        curTrim.length === 0 ||
        /^(?:`{3,}|~{3,})/.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        /^(?:---+|\*\*\*+|___+)$/.test(curTrim)
      ) {
        break;
      }
      paraLines.push(lines[idx]!);
      idx += 1;
    }
    const p = createEl(doc, 'p', { class: 'ov-md-p' });
    renderInlineInto(doc, p, paraLines.join('\n'), budget);
    container.appendChild(p);
  }

  return container;
}
