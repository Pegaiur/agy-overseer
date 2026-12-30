// packages/protocol/src/ovsr-action.ts — 唯一末尾顶层 ovsr-action 围栏解析与流式安全扫描（零 node:*、零 DOM）

import type { ProtocolTurnContext } from './turn-context.ts';
import {
  OVSR_ACTION_MAX_JSON_BYTES,
  validateActionForStage,
  validateOvsrActionObject,
  type OvsrActionParseResult,
} from './ovsr-action-validate.ts';

export {
  OVSR_ACTION_MAX_ASK_QUESTION_CHARS,
  OVSR_ACTION_MAX_ASK_TARGETS,
  OVSR_ACTION_MAX_JSON_BYTES,
  OVSR_ACTION_MAX_OPTIONS,
  OVSR_ACTION_MAX_OPTION_CHARS,
  OVSR_ACTION_MAX_REFS,
  OVSR_ACTION_MAX_REF_CHARS,
  OVSR_ACTION_MAX_TEXT_CHARS,
  REVIEW_OUTCOMES,
  REWORK_OUTCOMES,
  validateActionForStage,
  validateOvsrActionObject,
  type OvsrAction,
  type OvsrActionErrorCode,
  type OvsrActionParseResult,
  type ReviewOutcome,
  type ReworkOutcome,
} from './ovsr-action-validate.ts';

/** 纯 ES2022 UTF-8 字节长度计算（零 Buffer / TextEncoder 依赖）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

interface FenceBlock {
  readonly body: string;
  readonly oversized: boolean;
}

interface FenceScannerState {
  inFence: boolean;
  fenceChar: '`' | '~' | '';
  fenceLen: number;
  fenceLang: string;
  fenceNested: boolean;
  fenceBodyLines: string[];
  fenceBodyBytes: number;
  fenceBodyOversized: boolean;
  listContentIndent: number | null;
  actionBlocks: FenceBlock[];
  sawNonWhitespaceAfterAction: boolean;
  pendingLine: string;
}

function leadingSpacesCount(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch === 32) n += 1;
    else if (ch === 9) n += 4 - (n % 4);
    else break;
  }
  return n;
}

function visualColumnWidth(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 9) n += 4 - (n % 4);
    else n += 1;
  }
  return n;
}

function parseListPrefix(line: string): { readonly contentIndent: number; readonly rest: string } | null {
  const m = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/.exec(line);
  if (!m) return null;
  const prefixText = m[0].slice(0, m[0].length - m[3]!.length);
  const contentIndent = visualColumnWidth(prefixText);
  return { contentIndent: Math.max(2, contentIndent), rest: m[3]! };
}

function processCompleteLine(state: FenceScannerState, rawLine: string): void {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

  if (!state.inFence) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }

    const indent = leadingSpacesCount(line);
    // 识别 CommonMark 列表项（含列表项同行紧跟开围栏如 `- ~~~ts` 或 `1. ```json`）
    const listInfo = parseListPrefix(line);
    if (listInfo !== null) {
      state.listContentIndent =
        state.listContentIndent === null
          ? listInfo.contentIndent
          : Math.min(state.listContentIndent, listInfo.contentIndent);
      if (state.actionBlocks.length > 0) {
        state.sawNonWhitespaceAfterAction = true;
      }
      const inlineFence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(listInfo.rest);
      if (inlineFence) {
        const marker = inlineFence[1]!;
        const info = (inlineFence[2] ?? '').trim();
        const ch = marker[0] as '`' | '~';
        if (!(ch === '`' && info.includes('`'))) {
          state.inFence = true;
          state.fenceChar = ch;
          state.fenceLen = marker.length;
          state.fenceLang = info.split(/\s+/)[0]?.toLowerCase() ?? '';
          state.fenceNested = true;
          state.fenceBodyLines = [];
          state.fenceBodyBytes = 0;
          state.fenceBodyOversized = false;
        }
      }
      return;
    }

    // 块引用行（> ...）不作为顶层围栏
    if (/^ {0,3}>/.test(line)) {
      if (state.actionBlocks.length > 0) {
        state.sawNonWhitespaceAfterAction = true;
      }
      return;
    }

    const inListContinuation = state.listContentIndent !== null && indent >= state.listContentIndent;
    if (!inListContinuation && indent < (state.listContentIndent ?? 0)) {
      state.listContentIndent = null;
    }

    // 任意缩进开围栏（顶层 <=3 空格，列表内可 >=2 空格）
    const openMatch = /^( *)(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (openMatch) {
      const openIndent = openMatch[1]!.length;
      const marker = openMatch[2]!;
      const info = (openMatch[3] ?? '').trim();
      const ch = marker[0] as '`' | '~';
      const isNestedFence = inListContinuation || openIndent > 3;
      if (ch === '`' && info.includes('`')) {
        if (state.actionBlocks.length > 0) {
          state.sawNonWhitespaceAfterAction = true;
        }
        return;
      }
      if (state.actionBlocks.length > 0) {
        state.sawNonWhitespaceAfterAction = true;
      }
      state.inFence = true;
      state.fenceChar = ch;
      state.fenceLen = marker.length;
      state.fenceLang = info.split(/\s+/)[0]?.toLowerCase() ?? '';
      state.fenceNested = isNestedFence;
      state.fenceBodyLines = [];
      state.fenceBodyBytes = 0;
      state.fenceBodyOversized = false;
      return;
    }

    if (state.actionBlocks.length > 0) {
      state.sawNonWhitespaceAfterAction = true;
    }
    return;
  }

  const closeMatch = /^( *)(`{3,}|~{3,})[ \t]*$/.exec(line);
  const closeIndentOk = closeMatch ? (state.fenceNested ? true : closeMatch[1]!.length <= 3) : false;
  if (closeMatch && closeIndentOk && closeMatch[2]![0] === state.fenceChar && closeMatch[2]!.length >= state.fenceLen) {
    if (!state.fenceNested && state.fenceLang === 'ovsr-action') {
      state.actionBlocks.push({
        body: state.fenceBodyOversized ? '' : state.fenceBodyLines.join('\n'),
        oversized: state.fenceBodyOversized,
      });
    }
    state.inFence = false;
    state.fenceChar = '';
    state.fenceLen = 0;
    state.fenceLang = '';
    state.fenceNested = false;
    state.fenceBodyLines = [];
    state.fenceBodyBytes = 0;
    state.fenceBodyOversized = false;
    return;
  }

  if (!state.fenceNested && state.fenceLang === 'ovsr-action' && !state.fenceBodyOversized) {
    const lineBytes = utf8ByteLength(line) + (state.fenceBodyLines.length > 0 ? 1 : 0);
    state.fenceBodyBytes += lineBytes;
    if (state.fenceBodyBytes > OVSR_ACTION_MAX_JSON_BYTES + 64) {
      state.fenceBodyOversized = true;
      state.fenceBodyLines = [];
    } else {
      state.fenceBodyLines.push(line);
    }
  }
}

export interface OvsrActionScanner {
  push(chunk: string): void;
  finish(options?: {
    readonly truncated?: boolean;
    readonly completeConfirmed?: boolean;
    readonly requireExplicit?: boolean;
    readonly turnContext?: ProtocolTurnContext;
  }): OvsrActionParseResult;
}

/** 流式安全扫描器：逐块解析完整报告，截断/无法确认完整性时一律返回 action_parse_incomplete。 */
export function createOvsrActionScanner(): OvsrActionScanner {
  const state: FenceScannerState = {
    inFence: false,
    fenceChar: '',
    fenceLen: 0,
    fenceLang: '',
    fenceNested: false,
    fenceBodyLines: [],
    fenceBodyBytes: 0,
    fenceBodyOversized: false,
    listContentIndent: null,
    actionBlocks: [],
    sawNonWhitespaceAfterAction: false,
    pendingLine: '',
  };

  return {
    push(chunk: string): void {
      if (!chunk) return;
      let start = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk.charCodeAt(i) === 10) {
          const piece = chunk.slice(start, i);
          const fullLine = state.pendingLine.length > 0 ? state.pendingLine + piece : piece;
          state.pendingLine = '';
          processCompleteLine(state, fullLine);
          start = i + 1;
        }
      }
      if (start < chunk.length) state.pendingLine += chunk.slice(start);
    },

    finish(options): OvsrActionParseResult {
      if (options?.truncated === true || options?.completeConfirmed === false) {
        return {
          ok: false,
          implicit: false,
          errorCode: 'action_parse_incomplete',
          errorReason: 'action_parse_incomplete',
          errorMessage: '报告未能完整读取，禁止从截断预览猜测裁决动作。',
        };
      }
      if (state.pendingLine.length > 0) {
        processCompleteLine(state, state.pendingLine);
        state.pendingLine = '';
      }
      if (state.inFence && !state.fenceNested && state.fenceLang === 'ovsr-action') {
        return {
          ok: false,
          implicit: false,
          errorCode: 'unclosed_action_fence',
          errorReason: 'invalid_action',
          errorMessage: 'ovsr-action 围栏未闭合。',
        };
      }
      if (state.actionBlocks.length === 0) {
        if (options?.requireExplicit) {
          return {
            ok: false,
            implicit: true,
            errorCode: 'missing_action',
            errorReason: 'invalid_action',
            errorMessage: '当前阶段要求显式 ovsr-action 块。',
          };
        }
        const implicitRes: OvsrActionParseResult = {
          ok: true,
          implicit: true,
          action: { action: 'complete' },
        };
        return options?.turnContext ? validateActionForStage(implicitRes, options.turnContext) : implicitRes;
      }
      if (state.actionBlocks.length > 1) {
        return {
          ok: false,
          implicit: false,
          errorCode: 'duplicate_action',
          errorReason: 'invalid_action',
          errorMessage: `检测到 ${state.actionBlocks.length} 个 ovsr-action 围栏块，仅允许末尾唯一 1 个。`,
        };
      }
      if (state.sawNonWhitespaceAfterAction) {
        return {
          ok: false,
          implicit: false,
          errorCode: 'trailing_content_after_action',
          errorReason: 'invalid_action',
          errorMessage: 'ovsr-action 围栏块必须位于报告末尾，其后仅允许空白字符。',
        };
      }
      const block = state.actionBlocks[0]!;
      if (block.oversized || utf8ByteLength(block.body) > OVSR_ACTION_MAX_JSON_BYTES) {
        return {
          ok: false,
          implicit: false,
          errorCode: 'action_too_large',
          errorReason: 'invalid_action',
          errorMessage: `ovsr-action JSON 超过 ${OVSR_ACTION_MAX_JSON_BYTES} UTF-8 字节上限。`,
        };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(block.body);
      } catch {
        return {
          ok: false,
          implicit: false,
          errorCode: 'invalid_json',
          errorReason: 'invalid_action',
          errorMessage: 'ovsr-action 围栏内容不是合法 JSON。',
        };
      }
      const validated = validateOvsrActionObject(parsedJson);
      return options?.turnContext ? validateActionForStage(validated, options.turnContext) : validated;
    },
  };
}

/** 一次性解析完整报告文本中的末尾顶层 ovsr-action 围栏。 */
export function parseOvsrAction(
  reportText: string | null | undefined,
  options?: {
    readonly truncated?: boolean;
    readonly completeConfirmed?: boolean;
    readonly requireExplicit?: boolean;
    readonly turnContext?: ProtocolTurnContext;
  },
): OvsrActionParseResult {
  if (reportText === null || reportText === undefined) {
    return {
      ok: false,
      implicit: false,
      errorCode: 'action_parse_incomplete',
      errorReason: 'action_parse_incomplete',
      errorMessage: '完整报告文本缺失，无法确认 ovsr-action。',
    };
  }
  const scanner = createOvsrActionScanner();
  scanner.push(reportText);
  return scanner.finish(options);
}

/**
 * 复用权威围栏扫描状态机剔除已闭合的顶层 ovsr-action 围栏（兼容反引号/波浪号、长度 >=3、前置空格与大小写变体），
 * 保留非顶层示例围栏与未闭合文本；供摘要/预览提取与协议层保持单一真源。
 */
export function stripTopLevelOvsrActionFences(text: string): string {
  return stripTopLevelOvsrActionFencesFrom(text, 0);
}

/**
 * 基于完整报告文本执行权威围栏扫描，仅返回 tailStartOffset 之后位于顶层 ovsr-action 围栏之外的正文。
 * 防止工具调用分段落在开围栏与闭围栏之间时，末段把动作 JSON 或闭围栏误判为独立收尾正文。
 */
export function stripTopLevelOvsrActionTail(text: string, tailStartOffset: number): string {
  return stripTopLevelOvsrActionFencesFrom(text, tailStartOffset);
}

function stripTopLevelOvsrActionFencesFrom(text: string, startOffset: number): string {
  const clampedStart = Math.max(0, Math.min(text.length, startOffset));
  const state: FenceScannerState = {
    inFence: false,
    fenceChar: '',
    fenceLen: 0,
    fenceLang: '',
    fenceNested: false,
    fenceBodyLines: [],
    fenceBodyBytes: 0,
    fenceBodyOversized: false,
    listContentIndent: null,
    actionBlocks: [],
    sawNonWhitespaceAfterAction: false,
    pendingLine: '',
  };
  const keptSlices: string[] = [];
  let pendingActionSlices: string[] = [];
  const isTopLevelActionFence = (): boolean =>
    state.inFence && !state.fenceNested && state.fenceLang === 'ovsr-action';

  const sliceVisible = (rawLine: string, lineStart: number): string => {
    const lineEnd = lineStart + rawLine.length;
    if (lineEnd <= clampedStart) return '';
    if (lineStart >= clampedStart) return rawLine;
    return rawLine.slice(clampedStart - lineStart);
  };

  const lines = text.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const lineWithSep = i < lines.length - 1 ? `${rawLine}\n` : rawLine;
    const wasInTopAction = isTopLevelActionFence();
    processCompleteLine(state, rawLine);
    const nowInTopAction = isTopLevelActionFence();
    const visible = sliceVisible(lineWithSep, offset);
    offset += lineWithSep.length;

    if (!wasInTopAction && nowInTopAction) {
      pendingActionSlices = visible ? [visible] : [];
    } else if (wasInTopAction && nowInTopAction) {
      if (visible) pendingActionSlices.push(visible);
    } else if (wasInTopAction && !nowInTopAction) {
      pendingActionSlices = [];
    } else if (visible) {
      keptSlices.push(visible);
    }
  }
  if (pendingActionSlices.length > 0) {
    keptSlices.push(...pendingActionSlices);
  }
  return keptSlices.join('').trim();
}
