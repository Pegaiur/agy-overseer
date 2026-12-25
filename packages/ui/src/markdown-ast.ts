// packages/ui/src/markdown-ast.ts — 零外部依赖有界安全 Markdown AST 解析器（支持 GFM 表格/任务列表/安全链接白名单）

export const MARKDOWN_AST_MAX_CHARS = 128 * 1024;
export const MARKDOWN_AST_MAX_NODES = 2_000;

const SAFE_LINK_PROTOCOL_RE = /^(?:https?:\/\/|mailto:)/i;
const CONTROL_AND_SPACE_RE = /[\u0000-\u001F\u007F\s]+/g;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*([A-Za-z0-9_.+-]*)\s*$/;
const HR_RE = /^(?:---+|\*\*\*+|___+)$/;
const UL_ITEM_RE = /^[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^(\d+)\.\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null;

export type MarkdownInlineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'strong'; readonly children: readonly MarkdownInlineNode[] }
  | { readonly kind: 'em'; readonly children: readonly MarkdownInlineNode[] }
  | { readonly kind: 'del'; readonly children: readonly MarkdownInlineNode[] }
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'link'; readonly href: string; readonly children: readonly MarkdownInlineNode[] };

export interface MarkdownListItem {
  readonly checked: boolean | null;
  readonly children: readonly MarkdownInlineNode[];
}

export type MarkdownBlockNode =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly MarkdownInlineNode[] }
  | { readonly kind: 'paragraph'; readonly children: readonly MarkdownInlineNode[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly MarkdownListItem[] }
  | {
      readonly kind: 'table';
      readonly alignments: readonly MarkdownTableAlign[];
      readonly header: readonly (readonly MarkdownInlineNode[])[];
      readonly rows: readonly (readonly (readonly MarkdownInlineNode[])[])[];
    }
  | { readonly kind: 'code_block'; readonly lang: string; readonly code: string }
  | { readonly kind: 'blockquote'; readonly children: readonly MarkdownBlockNode[] }
  | { readonly kind: 'hr' };

export interface MarkdownDocument {
  readonly blocks: readonly MarkdownBlockNode[];
  readonly truncated: boolean;
  readonly fallbackText: string | null;
  readonly reason: 'char_limit' | 'node_limit' | null;
}

export interface ParseMarkdownAstOptions {
  readonly maxChars?: number;
  readonly maxNodes?: number;
}

interface NodeBudget {
  count: number;
  readonly max: number;
  exceeded: boolean;
}

function consumeNode(budget: NodeBudget, amount = 1): boolean {
  budget.count += amount;
  if (budget.count > budget.max) {
    budget.exceeded = true;
    return false;
  }
  return true;
}

/** 严格协议白名单校验：仅放行 https://、http:// 与 mailto:，拒绝 javascript:/data:/vbscript: 及控制字符绕过。 */
export function isSafeMarkdownHref(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  const compact = trimmed.replace(CONTROL_AND_SPACE_RE, '');
  if (compact.length === 0) return false;
  if (!SAFE_LINK_PROTOCOL_RE.test(compact)) return false;
  if (/^mailto:$/i.test(compact)) return false;
  return true;
}

function parseInline(text: string, budget: NodeBudget, depth = 0): MarkdownInlineNode[] {
  if (budget.exceeded || text.length === 0) return [];
  if (depth > 8) {
    consumeNode(budget);
    return [{ kind: 'text', text }];
  }

  const nodes: MarkdownInlineNode[] = [];
  let plain = '';
  let i = 0;

  const flushPlain = (): void => {
    if (plain.length === 0) return;
    if (consumeNode(budget)) {
      nodes.push({ kind: 'text', text: plain });
    }
    plain = '';
  };

  while (i < text.length) {
    if (budget.exceeded) return nodes;
    const ch = text[i]!;

    // 反斜杠转义常见 Markdown 标点
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|~]/.test(text[i + 1]!)) {
      plain += text[i + 1]!;
      i += 2;
      continue;
    }

    // 行内代码 `code`
    if (ch === '`') {
      const closeIdx = text.indexOf('`', i + 1);
      if (closeIdx > i + 1) {
        flushPlain();
        if (!consumeNode(budget)) return nodes;
        nodes.push({ kind: 'code', code: text.slice(i + 1, closeIdx) });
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
          const href = text.slice(closeBracket + 2, closeParen).trim();
          flushPlain();
          if (isSafeMarkdownHref(href)) {
            if (!consumeNode(budget)) return nodes;
            nodes.push({
              kind: 'link',
              href,
              children: parseInline(label, budget, depth + 1),
            });
          } else {
            // 危险协议降级为纯文本节点，不生成 <a>
            if (!consumeNode(budget)) return nodes;
            nodes.push({ kind: 'text', text: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 加粗 **text**
    if (ch === '*' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('**', i + 2);
      if (closeIdx > i + 2) {
        flushPlain();
        if (!consumeNode(budget)) return nodes;
        nodes.push({ kind: 'strong', children: parseInline(text.slice(i + 2, closeIdx), budget, depth + 1) });
        i = closeIdx + 2;
        continue;
      }
    }

    // 删除线 ~~text~~
    if (ch === '~' && text[i + 1] === '~') {
      const closeIdx = text.indexOf('~~', i + 2);
      if (closeIdx > i + 2) {
        flushPlain();
        if (!consumeNode(budget)) return nodes;
        nodes.push({ kind: 'del', children: parseInline(text.slice(i + 2, closeIdx), budget, depth + 1) });
        i = closeIdx + 2;
        continue;
      }
    }

    // 斜体 *text*
    if (ch === '*' && text[i + 1] !== '*') {
      const closeIdx = text.indexOf('*', i + 1);
      if (closeIdx > i + 1 && text[i + 1] !== ' ' && text[closeIdx - 1] !== ' ') {
        flushPlain();
        if (!consumeNode(budget)) return nodes;
        nodes.push({ kind: 'em', children: parseInline(text.slice(i + 1, closeIdx), budget, depth + 1) });
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function splitTableRow(rawLine: string): string[] {
  let line = rawLine.trim();
  if (line.startsWith('|')) line = line.slice(1);
  if (line.endsWith('|') && !line.endsWith('\\|')) line = line.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (line[i] === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += line[i]!;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(rawLine: string): MarkdownTableAlign[] | null {
  if (!rawLine.includes('|') && !rawLine.includes('-')) return null;
  const cells = splitTableRow(rawLine);
  if (cells.length === 0) return null;
  const alignments: MarkdownTableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_SEP_CELL_RE.test(cell)) return null;
    const startsColon = cell.startsWith(':');
    const endsColon = cell.endsWith(':');
    if (startsColon && endsColon) alignments.push('center');
    else if (endsColon) alignments.push('right');
    else if (startsColon) alignments.push('left');
    else alignments.push(null);
  }
  return alignments;
}

function isTableStart(lines: readonly string[], idx: number): MarkdownTableAlign[] | null {
  if (idx + 1 >= lines.length) return null;
  const headerLine = lines[idx]!.trim();
  const sepLine = lines[idx + 1]!.trim();
  if (!headerLine.includes('|') || !sepLine.includes('-')) return null;
  const alignments = parseTableAlignments(sepLine);
  if (!alignments) return null;
  const headerCells = splitTableRow(headerLine);
  if (headerCells.length === 0 || headerCells.length !== alignments.length) return null;
  return alignments;
}

function isBlockStarter(lines: readonly string[], idx: number): boolean {
  const trimmed = lines[idx]!.trim();
  if (trimmed.length === 0) return true;
  if (FENCE_OPEN_RE.test(trimmed)) return true;
  if (HEADING_RE.test(trimmed)) return true;
  if (HR_RE.test(trimmed)) return true;
  if (trimmed.startsWith('>')) return true;
  if (UL_ITEM_RE.test(trimmed)) return true;
  if (OL_ITEM_RE.test(trimmed)) return true;
  if (isTableStart(lines, idx) !== null) return true;
  return false;
}

function parseBlocks(lines: readonly string[], budget: NodeBudget, quoteDepth = 0): MarkdownBlockNode[] {
  const blocks: MarkdownBlockNode[] = [];
  let idx = 0;

  while (idx < lines.length) {
    if (budget.exceeded) return blocks;
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      idx += 1;
      continue;
    }

    // 1. 围栏代码块
    const fenceMatch = FENCE_OPEN_RE.exec(trimmed);
    if (fenceMatch) {
      if (!consumeNode(budget)) return blocks;
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? '';
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length) {
        const cur = lines[idx]!;
        const curTrim = cur.trim();
        if (curTrim.length >= fenceLen && curTrim.replaceAll(fenceChar, '') === '') {
          idx += 1;
          break;
        }
        codeLines.push(cur);
        idx += 1;
      }
      blocks.push({ kind: 'code_block', lang, code: codeLines.join('\n') });
      continue;
    }

    // 2. 标题 h1-h6
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      if (!consumeNode(budget)) return blocks;
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        kind: 'heading',
        level,
        children: parseInline(headingMatch[2]!.trim(), budget),
      });
      idx += 1;
      continue;
    }

    // 3. 水平线
    if (HR_RE.test(trimmed)) {
      if (!consumeNode(budget)) return blocks;
      blocks.push({ kind: 'hr' });
      idx += 1;
      continue;
    }

    // 4. GFM 表格（每行与每个单元格含空/补齐单元格均严格计入节点预算，防止稀疏大表绕过 maxNodes）
    const tableAligns = isTableStart(lines, idx);
    if (tableAligns) {
      const colCount = tableAligns.length;
      // 表格容器(1) + 表头行(1) + colCount 个表头单元格
      if (!consumeNode(budget, 2 + colCount)) return blocks;
      const headerRaw = splitTableRow(lines[idx]!);
      const header: (readonly MarkdownInlineNode[])[] = [];
      for (let c = 0; c < colCount; c += 1) {
        if (budget.exceeded) return blocks;
        header.push(parseInline(headerRaw[c] ?? '', budget));
      }
      idx += 2;
      const rows: (readonly MarkdownInlineNode[])[][] = [];
      while (idx < lines.length) {
        if (budget.exceeded) return blocks;
        const rowLine = lines[idx]!.trim();
        if (rowLine.length === 0 || !rowLine.includes('|')) break;
        // 每条数据行(1) + colCount 个单元格（含空单元格与补齐单元格）
        if (!consumeNode(budget, 1 + colCount)) return blocks;
        const rawCells = splitTableRow(rowLine);
        const rowCells: (readonly MarkdownInlineNode[])[] = [];
        for (let c = 0; c < colCount; c += 1) {
          if (budget.exceeded) return blocks;
          rowCells.push(parseInline(rawCells[c] ?? '', budget));
        }
        rows.push(rowCells);
        idx += 1;
      }
      blocks.push({ kind: 'table', alignments: tableAligns, header, rows });
      continue;
    }

    // 5. 引用块
    if (trimmed.startsWith('>')) {
      if (!consumeNode(budget)) return blocks;
      const quoteLines: string[] = [];
      while (idx < lines.length && lines[idx]!.trim().startsWith('>')) {
        quoteLines.push(lines[idx]!.trim().replace(/^>\s?/, ''));
        idx += 1;
      }
      const children: MarkdownBlockNode[] =
        quoteDepth < 4
          ? parseBlocks(quoteLines, budget, quoteDepth + 1)
          : [{ kind: 'paragraph', children: parseInline(quoteLines.join('\n'), budget) }];
      blocks.push({ kind: 'blockquote', children });
      continue;
    }

    // 6. 无序列表（含 GFM 任务列表 - [ ] / - [x]）
    if (UL_ITEM_RE.test(trimmed)) {
      if (!consumeNode(budget)) return blocks;
      const items: MarkdownListItem[] = [];
      while (idx < lines.length) {
        if (budget.exceeded) return blocks;
        const m = UL_ITEM_RE.exec(lines[idx]!.trim());
        if (!m) break;
        if (!consumeNode(budget)) return blocks;
        const rawItem = m[1]!;
        const taskMatch = TASK_PREFIX_RE.exec(rawItem);
        if (taskMatch) {
          items.push({
            checked: taskMatch[1]!.toLowerCase() === 'x',
            children: parseInline(taskMatch[2]!, budget),
          });
        } else {
          items.push({ checked: null, children: parseInline(rawItem, budget) });
        }
        idx += 1;
      }
      blocks.push({ kind: 'list', ordered: false, start: 1, items });
      continue;
    }

    // 7. 有序列表
    const olFirst = OL_ITEM_RE.exec(trimmed);
    if (olFirst) {
      if (!consumeNode(budget)) return blocks;
      const start = Math.max(1, Number.parseInt(olFirst[1]!, 10) || 1);
      const items: MarkdownListItem[] = [];
      while (idx < lines.length) {
        if (budget.exceeded) return blocks;
        const m = OL_ITEM_RE.exec(lines[idx]!.trim());
        if (!m) break;
        if (!consumeNode(budget)) return blocks;
        items.push({ checked: null, children: parseInline(m[2]!, budget) });
        idx += 1;
      }
      blocks.push({ kind: 'list', ordered: true, start, items });
      continue;
    }

    // 8. 段落（合并连续普通文本行）
    if (!consumeNode(budget)) return blocks;
    const paraLines: string[] = [lines[idx]!];
    idx += 1;
    while (idx < lines.length && !isBlockStarter(lines, idx)) {
      paraLines.push(lines[idx]!);
      idx += 1;
    }
    blocks.push({ kind: 'paragraph', children: parseInline(paraLines.join('\n'), budget) });
  }

  return blocks;
}

/**
 * 解析受限安全 Markdown AST：
 * - 零外部依赖、零 HTML 注入；
 * - 超出字符上限或节点上限时安全降级为纯文本（truncated: true）。
 */
export function parseMarkdownAst(
  source: string,
  options: ParseMarkdownAstOptions = {},
): MarkdownDocument {
  const text = typeof source === 'string' ? source : '';
  const maxChars =
    typeof options.maxChars === 'number' && Number.isFinite(options.maxChars)
      ? Math.max(0, Math.floor(options.maxChars))
      : MARKDOWN_AST_MAX_CHARS;
  const maxNodes =
    typeof options.maxNodes === 'number' && Number.isFinite(options.maxNodes)
      ? Math.max(1, Math.floor(options.maxNodes))
      : MARKDOWN_AST_MAX_NODES;

  if (text.length > maxChars) {
    return {
      blocks: [],
      truncated: true,
      fallbackText: text,
      reason: 'char_limit',
    };
  }

  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const budget: NodeBudget = { count: 0, max: maxNodes, exceeded: false };
  const blocks = parseBlocks(lines, budget);

  if (budget.exceeded) {
    return {
      blocks: [],
      truncated: true,
      fallbackText: text,
      reason: 'node_limit',
    };
  }

  return {
    blocks,
    truncated: false,
    fallbackText: null,
    reason: null,
  };
}
