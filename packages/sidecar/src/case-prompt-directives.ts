// packages/sidecar/src/case-prompt-directives.ts — 一等协调者指令解析、作用域过滤、独立 16K 字符预算与去重渲染（零环叶模块）

import {
  STEP_MESSAGE_MAX_CHARS,
  type TurnHistoryVisibility,
  type TurnVia,
} from '@ovsr/protocol';
import type { PostView } from '@ovsr/store';

type DirectiveDeliveryScope = 'turn' | 'public' | 'brief';

function isDirectiveDeliveryScope(value: unknown): value is DirectiveDeliveryScope {
  return value === 'turn' || value === 'public' || value === 'brief';
}

/** 协调者指令独立总字符预算（UTF-16 字符口径，保证单条合法 16,384 字指令完整零截断）。 */
export const MAX_COORDINATOR_DIRECTIVES_TOTAL_CHARS = STEP_MESSAGE_MAX_CHARS;

export interface CoordinatorDirectiveEntry {
  readonly postId: number;
  readonly segment: number;
  readonly scope: DirectiveDeliveryScope;
  readonly message: string;
}

export interface ResolveCoordinatorDirectivesInput {
  readonly posts: readonly PostView[];
  readonly runDirectivePostId?: number;
  readonly legacyResumeMessage?: string;
  readonly isBlindTurn: boolean;
  readonly historyVisibility: TurnHistoryVisibility;
  readonly isInlineChild?: boolean;
  readonly via?: TurnVia;
  readonly solicitPostId?: number;
  readonly deliveredDirectivePostIds?: ReadonlySet<number>;
  readonly maxTotalChars?: number;
}

export interface ResolvedCoordinatorDirectives {
  readonly briefSection: string | null;
  readonly instructionSection: string | null;
  readonly deliveredDirectivePostIds: readonly number[];
  readonly omittedDirectivePostIds: readonly number[];
  readonly selectedDirectives: readonly CoordinatorDirectiveEntry[];
  readonly usedLegacyResumeMessage: boolean;
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function truncateUtf16SafeLocal(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = Math.max(0, Math.floor(maxChars));
  if (cut > 0 && cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

/** 从完整帖子时间线提取全部携带有效正文的协调者指令（兼容 V6 control(step) 与历史 V5 control(resume)）。 */
export function extractCoordinatorDirectives(
  posts: readonly PostView[],
): readonly CoordinatorDirectiveEntry[] {
  const out: CoordinatorDirectiveEntry[] = [];
  for (const post of posts) {
    if (post.kind !== 'control') continue;
    const action = post.payload['action'];
    if (action !== 'resume' && action !== 'step') continue;
    const rawMsg = post.payload['message'];
    if (typeof rawMsg !== 'string') continue;
    const message = rawMsg.trim();
    if (message.length === 0) continue;

    const planObj =
      post.payload['plan'] && typeof post.payload['plan'] === 'object' && !Array.isArray(post.payload['plan'])
        ? (post.payload['plan'] as Record<string, unknown>)
        : undefined;

    let scope: DirectiveDeliveryScope;
    if (action === 'step') {
      const launchKind = typeof planObj?.['launchKind'] === 'string' ? planObj['launchKind'] : '';
      if (planObj?.['blind'] === true) {
        scope = 'brief';
      } else if (
        launchKind === 'answer_human' ||
        launchKind === 'rework' ||
        launchKind === 'retry'
      ) {
        scope = 'turn';
      } else {
        scope = 'public';
      }
    } else {
      const rawScope = post.payload['messageScope'];
      const planScope = planObj?.['messageScope'];
      scope = isDirectiveDeliveryScope(rawScope)
        ? rawScope
        : isDirectiveDeliveryScope(planScope)
          ? planScope
          : 'turn';
    }

    out.push({
      postId: post.id,
      segment: post.segment,
      scope,
      message,
    });
  }
  return out;
}

/** 从 Run input 安全提取正整数 directivePostId。 */
export function readRunDirectivePostId(
  runInput: Readonly<Record<string, unknown>> | undefined,
): number | undefined {
  return readPositiveInt(runInput?.['directivePostId']);
}

/**
 * 按作用域边界、delta 已交付集与独立 16K 字符预算筛选并渲染本轮协调者指令：
 * - 'turn'：仅投递给该次 resume 直接预留的 Run（postId === runDirectivePostId），绝不泄露给后续席位/轮次；
 * - 'public'：投递给后续非盲公开链全部合资格席位，严禁进入盲审轮或 self_only；
 * - 'brief'：作为中性共同约束附加段注入新开阶段（含新建盲审 Q2、公开轮与生产轮），严禁修改 cases.brief；
 *   创建时间早于该控制帖的既有盲审 Q1 补卷（solicitPostId < directive.postId）绝不注入；
 * - 独立 16,384 字符预算：完整容纳单条合法 16,384 字指令零截断；多条超限时优先保留当轮与最新指令，诚实披露省略旧指令 #postId。
 */
export function resolveCoordinatorDirectivesForTurn(
  input: ResolveCoordinatorDirectivesInput,
): ResolvedCoordinatorDirectives {
  const empty: ResolvedCoordinatorDirectives = {
    briefSection: null,
    instructionSection: null,
    deliveredDirectivePostIds: [],
    omittedDirectivePostIds: [],
    selectedDirectives: [],
    usedLegacyResumeMessage: false,
  };

  const maxTotalChars =
    typeof input.maxTotalChars === 'number' && Number.isFinite(input.maxTotalChars) && input.maxTotalChars >= 1
      ? Math.floor(input.maxTotalChars)
      : MAX_COORDINATOR_DIRECTIVES_TOTAL_CHARS;
  const runDirectivePostId = readPositiveInt(input.runDirectivePostId);
  const solicitPostId = readPositiveInt(input.solicitPostId);
  const deliveredSet = input.deliveredDirectivePostIds;
  const isStrictIsolated = input.isBlindTurn || input.historyVisibility === 'isolated';
  const isAskReplyTurn = input.isInlineChild === true || input.via === 'ask_reply';

  // 盲审状态下的 ask_reply 绝不注入任何指令；非盲 ask_reply 仅注入适用非盲宿主指令（public / brief，绝不注入 turn）
  if (isAskReplyTurn && isStrictIsolated) {
    return empty;
  }

  const allDirectives = extractCoordinatorDirectives(input.posts);
  const eligible: CoordinatorDirectiveEntry[] = [];

  for (const d of allDirectives) {
    if (deliveredSet?.has(d.postId)) continue;

    if (d.scope === 'turn') {
      if (isAskReplyTurn) continue;
      if (runDirectivePostId === undefined || d.postId !== runDirectivePostId) continue;
      // 纵深防线：盲审原 Q1 补卷（solicitPostId < directivePostId）绝不吸收后续控制帖
      if (isStrictIsolated && solicitPostId !== undefined && d.postId > solicitPostId) continue;
      eligible.push(d);
      continue;
    }

    if (d.scope === 'public') {
      if (isStrictIsolated) continue;
      eligible.push(d);
      continue;
    }

    // d.scope === 'brief'
    if (isStrictIsolated) {
      if (solicitPostId !== undefined) {
        // 仅注入创建时间晚于该控制帖的新开盲审（如 Q2.id > directivePostId）；既有 Q1（Q1.id < directivePostId）绝不吸收
        if (d.postId >= solicitPostId) continue;
      } else if (runDirectivePostId === undefined || d.postId > runDirectivePostId) {
        continue;
      }
    }
    eligible.push(d);
  }

  // 预算优先级：当轮直接 directivePostId 最高，其余按 postId 由新到旧分配，最终恢复时间正序渲染
  const prioritized = [...eligible].sort((a, b) => {
    const aIsCurrent = runDirectivePostId !== undefined && a.postId === runDirectivePostId ? 1 : 0;
    const bIsCurrent = runDirectivePostId !== undefined && b.postId === runDirectivePostId ? 1 : 0;
    if (aIsCurrent !== bIsCurrent) return bIsCurrent - aIsCurrent;
    return b.postId - a.postId;
  });

  const selected: CoordinatorDirectiveEntry[] = [];
  const omittedIds: number[] = [];
  let usedChars = 0;
  let clippedSingleFallback = false;

  for (const entry of prioritized) {
    const remaining = maxTotalChars - usedChars;
    if (entry.message.length <= remaining) {
      selected.push(entry);
      usedChars += entry.message.length;
    } else if (selected.length === 0) {
      // 仅针对手工篡改数据库超 16,384 字的极端异常做安全兜底，且不计入 deliveredDirectivePostIds
      selected.push({
        ...entry,
        message: `${truncateUtf16SafeLocal(entry.message, maxTotalChars)}\n（指令超过单条预算上限已截断）`,
      });
      usedChars = maxTotalChars;
      clippedSingleFallback = true;
    } else {
      omittedIds.push(entry.postId);
    }
  }

  selected.sort((a, b) => a.postId - b.postId);
  omittedIds.sort((a, b) => a - b);

  const deliveredDirectivePostIds = clippedSingleFallback
    ? []
    : selected.map((d) => d.postId);

  const briefDirectives = selected.filter((d) => d.scope === 'brief');
  const instructionDirectives = selected.filter((d) => d.scope !== 'brief');

  const omissionNote =
    omittedIds.length > 0
      ? `[已省略的历史指令]\n因协调者指令预算上限 ${maxTotalChars} 字符，已省略较早指令：${omittedIds.map((id) => `#${id}`).join('、')}。`
      : null;

  let briefSection: string | null = null;
  if (briefDirectives.length > 0) {
    const blocks = briefDirectives.map((d) => `### 共同约束 #${d.postId}\n${d.message}`);
    const body = `[共同约束补充]\n${blocks.join('\n\n')}`;
    briefSection =
      omissionNote && instructionDirectives.length === 0 ? `${body}\n\n${omissionNote}` : body;
  }

  const trimmedLegacy =
    runDirectivePostId === undefined && typeof input.legacyResumeMessage === 'string'
      ? input.legacyResumeMessage.trim()
      : '';
  let instructionSection: string | null = null;
  let usedLegacyResumeMessage = false;

  if (instructionDirectives.length > 0) {
    const blocks = instructionDirectives.map(
      (d) => `### 协调者指令 #${d.postId} (${d.scope})\n${d.message}`,
    );
    const body = `[协调者补充指令]\n${blocks.join('\n\n')}`;
    instructionSection = omissionNote ? `${body}\n\n${omissionNote}` : body;
  } else if (trimmedLegacy.length > 0) {
    usedLegacyResumeMessage = true;
    const body = `[协调者补充指令]\n${trimmedLegacy}`;
    instructionSection = omissionNote && !briefSection ? `${body}\n\n${omissionNote}` : body;
  } else if (omissionNote && !briefSection) {
    instructionSection = omissionNote;
  }

  return {
    briefSection,
    instructionSection,
    deliveredDirectivePostIds,
    omittedDirectivePostIds: omittedIds,
    selectedDirectives: selected,
    usedLegacyResumeMessage,
  };
}

/** 将中性共同约束附加段插入上下文段落（紧跟 [委托简报] 之后，绝不覆写原简报）。 */
export function injectBriefDirectivesIntoSections(
  sections: readonly string[],
  briefSection: string | null,
): readonly string[] {
  if (!briefSection || briefSection.trim().length === 0) return sections;
  const out = [...sections];
  const briefIdx = out.findIndex((s) => s.startsWith('[委托简报]'));
  if (briefIdx >= 0) {
    out.splice(briefIdx + 1, 0, briefSection);
    return out;
  }
  const deltaIdx = out.findIndex((s) => s.startsWith('[同一会话增量续聊]'));
  if (deltaIdx >= 0) {
    out.splice(deltaIdx + 1, 0, briefSection);
    return out;
  }
  const metaIdx = out.findIndex((s) => s.startsWith('[协作上下文]'));
  if (metaIdx >= 0) {
    out.splice(metaIdx + 1, 0, briefSection);
    return out;
  }
  out.unshift(briefSection);
  return out;
}
