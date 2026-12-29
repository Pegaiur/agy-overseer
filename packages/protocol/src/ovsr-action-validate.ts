// packages/protocol/src/ovsr-action-validate.ts — 4 封闭动作与阶段 outcome 校验（零 node:*、零 DOM）

import type { ProtocolTurnContext } from './turn-context.ts';

export const OVSR_ACTION_MAX_JSON_BYTES = 16384 as const;
export const OVSR_ACTION_MAX_TEXT_CHARS = 2000 as const;
export const OVSR_ACTION_MAX_ASK_QUESTION_CHARS = 4000 as const;
export const OVSR_ACTION_MAX_REFS = 16 as const;
export const OVSR_ACTION_MAX_REF_CHARS = 512 as const;
export const OVSR_ACTION_MAX_OPTIONS = 5 as const;
export const OVSR_ACTION_MAX_OPTION_CHARS = 200 as const;
export const OVSR_ACTION_MAX_ASK_TARGETS = 8 as const;

export const REVIEW_OUTCOMES = Object.freeze(['approve', 'changes_requested', 'unverified'] as const);
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

export const REWORK_OUTCOMES = Object.freeze(['changed', 'disputed', 'no_change'] as const);
export type ReworkOutcome = (typeof REWORK_OUTCOMES)[number];

const REVIEW_OUTCOME_SET: ReadonlySet<string> = new Set(REVIEW_OUTCOMES);
const REWORK_OUTCOME_SET: ReadonlySet<string> = new Set(REWORK_OUTCOMES);

export type OvsrAction =
  | { readonly action: 'ask_peer'; readonly to: readonly string[]; readonly question: string; readonly refs?: readonly string[] }
  | { readonly action: 'handover'; readonly to: string; readonly nextStep: string; readonly refs?: readonly string[] }
  | { readonly action: 'ask_human'; readonly question: string; readonly options?: readonly string[] }
  | { readonly action: 'complete'; readonly message?: string; readonly outcome?: string };

export type OvsrActionErrorCode =
  | 'action_parse_incomplete'
  | 'missing_action'
  | 'unclosed_action_fence'
  | 'duplicate_action'
  | 'trailing_content_after_action'
  | 'action_too_large'
  | 'invalid_json'
  | 'invalid_action'
  | 'missing_outcome'
  | 'invalid_outcome'
  | 'unexpected_outcome';

export interface OvsrActionParseResult {
  readonly ok: boolean;
  readonly implicit: boolean;
  readonly action?: OvsrAction;
  readonly errorCode?: OvsrActionErrorCode;
  readonly errorReason?: 'action_parse_incomplete' | 'invalid_action';
  readonly errorMessage?: string;
}

function failInvalid(
  errorMessage: string,
  errorCode: OvsrActionErrorCode = 'invalid_action',
  extra?: { readonly implicit?: boolean; readonly action?: OvsrAction },
): OvsrActionParseResult {
  return {
    ok: false,
    implicit: extra?.implicit ?? false,
    ...(extra?.action ? { action: extra.action } : {}),
    errorCode,
    errorReason: errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
    errorMessage,
  };
}

function validateRefs(raw: unknown): { ok: true; refs?: readonly string[] } | { ok: false; msg: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.length > OVSR_ACTION_MAX_REFS) {
    return { ok: false, msg: `refs 必须为最多 ${OVSR_ACTION_MAX_REFS} 项字符串数组。` };
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > OVSR_ACTION_MAX_REF_CHARS) {
      return { ok: false, msg: `refs 每项必须为 1–${OVSR_ACTION_MAX_REF_CHARS} 字符的非空字符串。` };
    }
    out.push(item.trim());
  }
  return { ok: true, refs: Object.freeze(out) };
}

function findExtraKey(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  const set = new Set(allowed);
  for (const k of Object.keys(obj)) if (!set.has(k)) return k;
  return null;
}

/** 校验解析出的 JSON 对象是否符合 4 封闭动作契约。 */
export function validateOvsrActionObject(raw: unknown): OvsrActionParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return failInvalid('ovsr-action JSON 顶层必须为对象。');
  }
  const obj = raw as Record<string, unknown>;
  const action = obj['action'];

  if (action === 'ask_peer') {
    const extra = findExtraKey(obj, ['action', 'to', 'question', 'refs']);
    if (extra) return failInvalid(`ask_peer 含未知字段：${extra}`);
    const rawTo = obj['to'];
    const rawList = typeof rawTo === 'string' ? [rawTo] : Array.isArray(rawTo) ? rawTo : null;
    if (!rawList || rawList.length < 1 || rawList.length > OVSR_ACTION_MAX_ASK_TARGETS) {
      return failInvalid(`ask_peer.to 必须为字符串或 1–${OVSR_ACTION_MAX_ASK_TARGETS} 项数组。`);
    }
    const toOut: string[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > 64) {
        return failInvalid('ask_peer.to 包含非法成员 ID。');
      }
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        toOut.push(trimmed);
      }
    }
    const question = obj['question'];
    if (typeof question !== 'string' || question.trim().length === 0 || question.length > OVSR_ACTION_MAX_ASK_QUESTION_CHARS) {
      return failInvalid(`ask_peer.question 必须为 1–${OVSR_ACTION_MAX_ASK_QUESTION_CHARS} 字符。`);
    }
    const refsRes = validateRefs(obj['refs']);
    if (!refsRes.ok) return failInvalid(refsRes.msg);
    return {
      ok: true,
      implicit: false,
      action: { action: 'ask_peer', to: Object.freeze(toOut), question: question.trim(), ...(refsRes.refs ? { refs: refsRes.refs } : {}) },
    };
  }

  if (action === 'handover') {
    const extra = findExtraKey(obj, ['action', 'to', 'nextStep', 'refs']);
    if (extra) return failInvalid(`handover 含未知字段：${extra}`);
    const to = obj['to'];
    if (typeof to !== 'string' || to.trim().length === 0 || to.length > 64) {
      return failInvalid('handover.to 必须为 1–64 字符的单个目标成员 ID。');
    }
    const nextStep = obj['nextStep'];
    if (typeof nextStep !== 'string' || nextStep.trim().length === 0 || nextStep.length > OVSR_ACTION_MAX_TEXT_CHARS) {
      return failInvalid(`handover.nextStep 必须为 1–${OVSR_ACTION_MAX_TEXT_CHARS} 字符。`);
    }
    const refsRes = validateRefs(obj['refs']);
    if (!refsRes.ok) return failInvalid(refsRes.msg);
    return {
      ok: true,
      implicit: false,
      action: { action: 'handover', to: to.trim(), nextStep: nextStep.trim(), ...(refsRes.refs ? { refs: refsRes.refs } : {}) },
    };
  }

  if (action === 'ask_human') {
    const extra = findExtraKey(obj, ['action', 'question', 'options']);
    if (extra) return failInvalid(`ask_human 含未知字段：${extra}`);
    const question = obj['question'];
    if (typeof question !== 'string' || question.trim().length === 0 || question.length > OVSR_ACTION_MAX_TEXT_CHARS) {
      return failInvalid(`ask_human.question 必须为 1–${OVSR_ACTION_MAX_TEXT_CHARS} 字符。`);
    }
    let options: readonly string[] | undefined;
    if (obj['options'] !== undefined) {
      if (!Array.isArray(obj['options']) || obj['options'].length > OVSR_ACTION_MAX_OPTIONS) {
        return failInvalid(`ask_human.options 最多 ${OVSR_ACTION_MAX_OPTIONS} 项。`);
      }
      const list: string[] = [];
      for (const opt of obj['options']) {
        if (typeof opt !== 'string' || opt.trim().length === 0 || opt.length > OVSR_ACTION_MAX_OPTION_CHARS) {
          return failInvalid(`ask_human.options 每项必须为 1–${OVSR_ACTION_MAX_OPTION_CHARS} 字符。`);
        }
        list.push(opt.trim());
      }
      options = Object.freeze(list);
    }
    return {
      ok: true,
      implicit: false,
      action: { action: 'ask_human', question: question.trim(), ...(options ? { options } : {}) },
    };
  }

  if (action === 'complete') {
    const extra = findExtraKey(obj, ['action', 'message', 'outcome']);
    if (extra) return failInvalid(`complete 含未知字段：${extra}`);
    let message: string | undefined;
    if (obj['message'] !== undefined) {
      if (typeof obj['message'] !== 'string' || obj['message'].length > OVSR_ACTION_MAX_TEXT_CHARS) {
        return failInvalid(`complete.message 必须为 <= ${OVSR_ACTION_MAX_TEXT_CHARS} 字符的字符串。`);
      }
      message = obj['message'];
    }
    let outcome: string | undefined;
    if (obj['outcome'] !== undefined) {
      if (typeof obj['outcome'] !== 'string' || obj['outcome'].trim().length === 0) {
        return failInvalid('complete.outcome 必须为非空字符串。', 'invalid_outcome');
      }
      outcome = obj['outcome'].trim();
    }
    return {
      ok: true,
      implicit: false,
      action: {
        action: 'complete',
        ...(message !== undefined ? { message } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
      },
    };
  }

  return failInvalid(`不支持的动作类型：${String(action)}`);
}

/** 结合 TurnContext 校验阶段 outcome 与深度 1 直连禁令（PEER_MAX_DEPTH=1）。 */
export function validateActionForStage(
  parsed: OvsrActionParseResult,
  turnContext: ProtocolTurnContext,
): OvsrActionParseResult {
  if (!parsed.ok || !parsed.action) return parsed;
  if (turnContext.via === 'ask_reply') {
    if (parsed.action.action === 'ask_peer' || parsed.action.action === 'handover') {
      return failInvalid(
        `深度 1 答疑回合禁止继续发起 ${parsed.action.action}（PEER_MAX_DEPTH=1）。`,
        'invalid_action',
        { implicit: parsed.implicit, action: parsed.action },
      );
    }
    return parsed;
  }
  if (parsed.action.action !== 'complete') return parsed;

  const outcome = parsed.action.outcome;
  if (turnContext.stage === 'review') {
    if (outcome === undefined) {
      return failInvalid('review 阶段 complete 缺少必填 outcome。', 'missing_outcome', {
        implicit: parsed.implicit,
        action: parsed.action,
      });
    }
    if (!REVIEW_OUTCOME_SET.has(outcome)) {
      return failInvalid(`review 阶段 complete.outcome 非法：${outcome}`, 'invalid_outcome', {
        implicit: parsed.implicit,
        action: parsed.action,
      });
    }
    return parsed;
  }

  if (turnContext.stage === 'rework') {
    if (outcome === undefined) {
      return failInvalid('rework 阶段 complete 缺少 outcome。', 'missing_outcome', {
        implicit: parsed.implicit,
        action: parsed.action,
      });
    }
    if (!REWORK_OUTCOME_SET.has(outcome)) {
      return failInvalid(`rework 阶段 complete.outcome 非法：${outcome}`, 'invalid_outcome', {
        implicit: parsed.implicit,
        action: parsed.action,
      });
    }
    return parsed;
  }

  if (outcome !== undefined) {
    return failInvalid(`阶段 ${turnContext.stage} 禁止携带 outcome：${outcome}`, 'unexpected_outcome', {
      implicit: parsed.implicit,
      action: parsed.action,
    });
  }
  return parsed;
}
