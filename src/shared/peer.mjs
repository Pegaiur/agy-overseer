// Worker 直连纯协议模块：零 node:* 依赖，负责回合末 ovsr-action 尾块解析校验、名册权限与深度 1 判定。
import {
  COMPLETE_OUTCOMES,
  isCompleteOutcome,
  isPlainObject,
  isProtocolStage,
  isReviewOutcome,
  isReworkOutcome,
} from './primitives.mjs';

export const PEER_ACTION_FENCE_INFO = 'ovsr-action';
export const PEER_ACTION_TYPES = Object.freeze(['ask_peer', 'handover', 'ask_human', 'complete']);
export const MAX_PEER_ACTION_BYTES = 8 * 1024;
export const PEER_MAX_DEPTH = 1;

const MAX_TEXT_CHARS = 2000;
const MAX_ASK_TARGETS = 8;
const MAX_REFS = 16;
const MAX_REF_LEN = 512;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_NO_NL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(str) {
  return UTF8_ENCODER.encode(String(str ?? '')).length;
}

function parseMemberId(value, label) {
  if (typeof value !== 'string') {
    return { ok: false, message: `${label} 必须为非空字符串。` };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || trimmed !== value || /\s/.test(value) || CONTROL_CHAR_RE.test(value)) {
    return { ok: false, message: `${label} 格式非法。` };
  }
  return { ok: true, value: trimmed };
}

function parseTextField(value, label, { required = true, maxLen = MAX_TEXT_CHARS } = {}) {
  if (value === undefined) {
    return required ? { ok: false, message: `${label} 为必填字符串。` } : { ok: true, value: undefined };
  }
  if (typeof value !== 'string' || value.includes('\0') || CONTROL_CHAR_NO_NL_RE.test(value)) {
    return { ok: false, message: `${label} 必须为合法文本字符串。` };
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    return { ok: false, message: `${label} 不能为空。` };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, message: `${label} 长度不能超过 ${maxLen} 字符。` };
  }
  return { ok: true, value: trimmed };
}

function parseStringList(value, label, { maxItems, maxItemLen, allowNewlines = false } = {}) {
  if (value === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(value)) {
    return { ok: false, message: `${label} 必须为字符串数组。` };
  }
  if (value.length > maxItems) {
    return { ok: false, message: `${label} 数量不能超过 ${maxItems} 项。` };
  }
  const out = [];
  const re = allowNewlines ? CONTROL_CHAR_NO_NL_RE : CONTROL_CHAR_RE;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.includes('\0') || re.test(item)) {
      return { ok: false, message: `${label}[${i}] 必须为合法字符串。` };
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > maxItemLen) {
      return { ok: false, message: `${label}[${i}] 长度必须在 1..${maxItemLen} 字符之间。` };
    }
    out.push(trimmed);
  }
  return { ok: true, value: out };
}

function validateOvsrActionPayload(parsed) {
  if (!isPlainObject(parsed)) {
    return { ok: false, code: 'invalid_action_schema', message: 'ovsr-action 必须是 JSON 对象。' };
  }
  if (typeof parsed.action !== 'string' || !PEER_ACTION_TYPES.includes(parsed.action)) {
    return {
      ok: false,
      code: 'invalid_action_schema',
      message: `ovsr-action.action 取值非法：${String(parsed.action)}`,
    };
  }

  const allowedKeysByAction = {
    ask_peer: ['action', 'to', 'question', 'refs'],
    handover: ['action', 'to', 'nextStep', 'refs'],
    ask_human: ['action', 'question', 'options'],
    complete: ['action', 'message', 'outcome'],
  };
  const allowed = new Set(allowedKeysByAction[parsed.action]);
  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        code: 'invalid_action_schema',
        message: `ovsr-action(${parsed.action}) 包含未授权字段：${key}`,
      };
    }
  }

  if (parsed.action === 'ask_peer') {
    let rawTargets = [];
    if (typeof parsed.to === 'string') {
      rawTargets = [parsed.to];
    } else if (Array.isArray(parsed.to)) {
      rawTargets = parsed.to;
    } else {
      return { ok: false, code: 'invalid_action_schema', message: 'ask_peer.to 必须为成员 ID 字符串或数组。' };
    }
    if (rawTargets.length === 0 || rawTargets.length > MAX_ASK_TARGETS) {
      return {
        ok: false,
        code: 'invalid_action_schema',
        message: `ask_peer.to 目标数量必须在 1..${MAX_ASK_TARGETS} 之间。`,
      };
    }
    const seen = new Set();
    const to = [];
    for (let i = 0; i < rawTargets.length; i += 1) {
      const checked = parseMemberId(rawTargets[i], `ask_peer.to[${i}]`);
      if (!checked.ok) return { ok: false, code: 'invalid_action_schema', message: checked.message };
      if (!seen.has(checked.value)) {
        seen.add(checked.value);
        to.push(checked.value);
      }
    }
    const question = parseTextField(parsed.question, 'ask_peer.question', { required: true });
    if (!question.ok) return { ok: false, code: 'invalid_action_schema', message: question.message };
    const refs = parseStringList(parsed.refs, 'ask_peer.refs', { maxItems: MAX_REFS, maxItemLen: MAX_REF_LEN });
    if (!refs.ok) return { ok: false, code: 'invalid_action_schema', message: refs.message };
    return {
      ok: true,
      action: {
        action: 'ask_peer',
        to,
        question: question.value,
        refs: refs.value,
      },
    };
  }

  if (parsed.action === 'handover') {
    const to = parseMemberId(parsed.to, 'handover.to');
    if (!to.ok) return { ok: false, code: 'invalid_action_schema', message: to.message };
    const nextStep = parseTextField(parsed.nextStep, 'handover.nextStep', { required: true });
    if (!nextStep.ok) return { ok: false, code: 'invalid_action_schema', message: nextStep.message };
    const refs = parseStringList(parsed.refs, 'handover.refs', { maxItems: MAX_REFS, maxItemLen: MAX_REF_LEN });
    if (!refs.ok) return { ok: false, code: 'invalid_action_schema', message: refs.message };
    return {
      ok: true,
      action: {
        action: 'handover',
        to: to.value,
        nextStep: nextStep.value,
        refs: refs.value,
      },
    };
  }

  if (parsed.action === 'ask_human') {
    const question = parseTextField(parsed.question, 'ask_human.question', { required: true });
    if (!question.ok) return { ok: false, code: 'invalid_action_schema', message: question.message };
    const options = parseStringList(parsed.options, 'ask_human.options', {
      maxItems: 5,
      maxItemLen: 200,
      allowNewlines: false,
    });
    if (!options.ok) return { ok: false, code: 'invalid_action_schema', message: options.message };
    return {
      ok: true,
      action: {
        action: 'ask_human',
        question: question.value,
        options: options.value,
      },
    };
  }

  const message = parseTextField(parsed.message, 'complete.message', { required: false });
  if (!message.ok) return { ok: false, code: 'invalid_action_schema', message: message.message };
  if (parsed.outcome !== undefined && !isCompleteOutcome(parsed.outcome)) {
    return {
      ok: false,
      code: 'invalid_action',
      message: `complete.outcome 取值非法：${String(parsed.outcome)}（仅允许 ${COMPLETE_OUTCOMES.join(' / ')}）。`,
    };
  }
  return {
    ok: true,
    action: {
      action: 'complete',
      ...(message.value !== undefined ? { message: message.value } : {}),
      ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
    },
  };
}

/**
 * 按协议阶段校验 parseOvsrAction 结果：
 * - review 仅允许 REVIEW_OUTCOMES，rework 仅允许 REWORK_OUTCOMES，跨阶段错写判 invalid_action；
 * - 显式区分缺失信号（status: 'missing'）与合法显式完成（status: 'complete'）及畸形拒绝（status: 'invalid'）。
 */
export function validateStageAction(evalResult, stage) {
  if (!isProtocolStage(stage)) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_action',
      implicit: false,
      hasAction: Boolean(evalResult?.hasAction),
      outcome: null,
      message: `未知协议阶段：${String(stage)}`,
    };
  }

  if (!evalResult || evalResult.ok === false) {
    const code = typeof evalResult?.code === 'string' ? evalResult.code : 'invalid_action';
    if (code === 'missing_action') {
      return {
        ok: false,
        status: 'missing',
        code: 'missing_action',
        implicit: true,
        hasAction: false,
        outcome: null,
        message: evalResult?.message || '回复末尾缺少控制块。',
      };
    }
    return {
      ok: false,
      status: 'invalid',
      code,
      implicit: false,
      hasAction: Boolean(evalResult?.hasAction),
      outcome: null,
      message: evalResult?.message || '控制块校验失败。',
    };
  }

  const action = evalResult.action;
  if (!action || typeof action !== 'object') {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_action',
      implicit: false,
      hasAction: Boolean(evalResult.hasAction),
      outcome: null,
      message: '控制块动作对象缺失。',
    };
  }

  if (action.action !== 'complete') {
    return {
      ok: true,
      status: 'non_complete',
      code: null,
      implicit: false,
      hasAction: true,
      outcome: null,
      action,
    };
  }

  const isImplicit = action.implicit === true || evalResult.hasAction === false;
  if (stage === 'review' || stage === 'rework') {
    if (isImplicit || action.outcome === undefined) {
      return {
        ok: false,
        status: 'missing',
        code: 'missing_outcome',
        implicit: isImplicit,
        hasAction: !isImplicit,
        outcome: null,
        message: `${stage} 阶段缺少显式 outcome。`,
      };
    }
    const allowed = stage === 'review' ? isReviewOutcome(action.outcome) : isReworkOutcome(action.outcome);
    if (!allowed) {
      return {
        ok: false,
        status: 'invalid',
        code: 'invalid_action',
        implicit: false,
        hasAction: true,
        outcome: action.outcome,
        message: `${stage} 阶段不允许 outcome="${String(action.outcome)}"。`,
      };
    }
    return {
      ok: true,
      status: 'complete',
      code: null,
      implicit: false,
      hasAction: true,
      outcome: action.outcome,
      action,
    };
  }

  // 非 review / rework 阶段携带 outcome 属于跨阶段错写
  if (!isImplicit && action.outcome !== undefined) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_action',
      implicit: false,
      hasAction: true,
      outcome: action.outcome,
      message: `${stage} 阶段不允许携带 outcome="${String(action.outcome)}"。`,
    };
  }

  return {
    ok: true,
    status: isImplicit ? 'implicit_complete' : 'complete',
    code: null,
    implicit: isImplicit,
    hasAction: !isImplicit,
    outcome: null,
    action,
  };
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

function matchFenceOpen(line) {
  const m = line.match(FENCE_OPEN_RE);
  if (!m) return null;
  return { char: m[1][0], len: m[1].length, info: m[2].trim() };
}

function isFenceCloseLine(line, fence) {
  const closeRe = new RegExp(`^\\s{0,3}${fence.char}{${fence.len},}\\s*$`);
  return closeRe.test(line);
}

/**
 * O(1) 内存单遍流式 ovsr-action 围栏扫描器：
 * 跟踪顶层代码块围栏、累计 ovsr-action 块数、仅保留最后一个完整块（<= maxBytes）、
 * 记录未闭合状态与尾随非空文本，供超长报告单遍流式读取与全报告唯一末尾块校验复用。
 */
export function createOvsrActionScanner({ maxBytes = MAX_PEER_ACTION_BYTES } = {}) {
  let carry = '';
  let activeFence = null;
  let blockCount = 0;
  let lastBlock = null;
  let trailingNonEmpty = false;
  let unclosed = false;

  function feedLine(line) {
    if (!activeFence) {
      const opened = matchFenceOpen(line);
      if (opened) {
        if (blockCount > 0 && opened.info !== PEER_ACTION_FENCE_INFO) {
          trailingNonEmpty = true;
        }
        activeFence = {
          ...opened,
          chunks: [],
          bytes: 0,
          tooLarge: false,
          leadingSeen: false,
          pendingBlankLines: 0,
        };
      } else if (blockCount > 0 && line.trim().length > 0) {
        trailingNonEmpty = true;
      }
      return;
    }

    if (isFenceCloseLine(line, activeFence)) {
      if (activeFence.info === PEER_ACTION_FENCE_INFO) {
        blockCount += 1;
        trailingNonEmpty = false;
        lastBlock = {
          text: activeFence.tooLarge ? '' : activeFence.chunks.join('').trim(),
          tooLarge: activeFence.tooLarge,
          closed: true,
        };
      }
      activeFence = null;
      return;
    }

    if (activeFence.info !== PEER_ACTION_FENCE_INFO || activeFence.tooLarge) {
      return;
    }
    if (!activeFence.leadingSeen) {
      if (line.trim().length === 0) return;
      activeFence.leadingSeen = true;
    }
    if (line.trim().length === 0) {
      activeFence.pendingBlankLines += 1;
      return;
    }
    const prefix = activeFence.chunks.length > 0
      ? '\n'.repeat(activeFence.pendingBlankLines + 1)
      : '';
    activeFence.pendingBlankLines = 0;
    const addedBytes = utf8ByteLength(prefix) + utf8ByteLength(line);
    if (activeFence.bytes + addedBytes > maxBytes) {
      activeFence.tooLarge = true;
      activeFence.chunks = [];
      activeFence.bytes = 0;
      return;
    }
    if (prefix) activeFence.chunks.push(prefix);
    activeFence.chunks.push(line);
    activeFence.bytes += addedBytes;
  }

  function feed(chunk) {
    if (!chunk) return;
    const combined = carry + String(chunk).replace(/\0/g, '');
    const parts = combined.split(/\r?\n/);
    carry = parts.pop() ?? '';
    for (let i = 0; i < parts.length; i += 1) {
      feedLine(parts[i]);
    }
  }

  function finish() {
    if (carry.length > 0) {
      feedLine(carry);
      carry = '';
    }
    if (activeFence && activeFence.info === PEER_ACTION_FENCE_INFO) {
      blockCount += 1;
      unclosed = true;
      trailingNonEmpty = false;
      lastBlock = {
        text: '',
        tooLarge: activeFence.tooLarge,
        closed: false,
      };
      activeFence = null;
    }
    return {
      blockCount,
      unclosed,
      trailingNonEmpty,
      lastBlock,
    };
  }

  return { feed, finish };
}

/**
 * 解析并校验回合末 ```ovsr-action 结构化尾块（借鉴 salon.mjs fenced block 扫描规则）。
 * - 普通单发无尾块（requireBlock=false）视为正常完成；
 * - 显式尾块格式错误一律保留 rawReport 原文报告并返回结构化未执行原因。
 */
export function parseOvsrAction(rawReport, { requireBlock = false, maxBytes = MAX_PEER_ACTION_BYTES } = {}) {
  const rawText = String(rawReport ?? '').replace(/\0/g, '');
  const lines = rawText.split(/\r?\n/);

  const actionBlocks = [];
  let activeFence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!activeFence) {
      const opened = matchFenceOpen(line);
      if (opened) {
        activeFence = {
          ...opened,
          startLine: i,
          endLine: null,
          contentLines: [],
        };
      }
      continue;
    }

    if (isFenceCloseLine(line, activeFence)) {
      activeFence.endLine = i;
      if (activeFence.info === PEER_ACTION_FENCE_INFO) {
        actionBlocks.push(activeFence);
      }
      activeFence = null;
    } else {
      activeFence.contentLines.push(line);
    }
  }

  if (activeFence && activeFence.info === PEER_ACTION_FENCE_INFO) {
    actionBlocks.push(activeFence);
  }

  if (actionBlocks.length === 0) {
    if (!requireBlock) {
      return {
        ok: true,
        hasAction: false,
        executed: false,
        action: { action: 'complete', implicit: true },
        bodyText: rawText.trim(),
        rawReport: rawText,
      };
    }
    return {
      ok: false,
      hasAction: false,
      executed: false,
      code: 'missing_action',
      message: `回复末尾缺少 \`\`\`${PEER_ACTION_FENCE_INFO} 控制块。`,
      bodyText: rawText.trim(),
      rawReport: rawText,
    };
  }

  if (actionBlocks.length > 1) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'duplicate_action',
      message: `回复包含 ${actionBlocks.length} 个 \`\`\`${PEER_ACTION_FENCE_INFO} 控制块，仅允许末尾唯一一个。`,
      bodyText: rawText.trim(),
      rawReport: rawText,
    };
  }

  const block = actionBlocks[0];
  const bodyText = lines.slice(0, block.startLine).join('\n').trim();
  if (block.endLine === null) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'unclosed_action',
      message: `回复中的 \`\`\`${PEER_ACTION_FENCE_INFO} 控制块未正确闭合。`,
      bodyText,
      rawReport: rawText,
    };
  }

  const trailingText = lines.slice(block.endLine + 1).join('\n').trim();
  if (trailingText.length > 0) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'non_trailing_action',
      message: `\`\`\`${PEER_ACTION_FENCE_INFO} 控制块必须位于回复最末尾，尾部不允许附带正文。`,
      bodyText,
      rawReport: rawText,
    };
  }

  const jsonText = block.contentLines.join('\n').trim();
  if (jsonText.length === 0) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'invalid_json',
      message: `\`\`\`${PEER_ACTION_FENCE_INFO} 控制块内容为空。`,
      bodyText,
      rawReport: rawText,
    };
  }

  if (utf8ByteLength(jsonText) > maxBytes) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'action_too_large',
      message: `${PEER_ACTION_FENCE_INFO} JSON 超出 ${maxBytes} B 上限。`,
      bodyText,
      rawReport: rawText,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: 'invalid_json',
      message: `${PEER_ACTION_FENCE_INFO} JSON 解析失败：${err?.message || 'invalid JSON'}`,
      bodyText,
      rawReport: rawText,
    };
  }

  const checked = validateOvsrActionPayload(parsed);
  if (!checked.ok) {
    return {
      ok: false,
      hasAction: true,
      executed: false,
      code: checked.code,
      message: checked.message,
      bodyText,
      rawReport: rawText,
    };
  }

  return {
    ok: true,
    hasAction: true,
    executed: true,
    action: checked.action,
    bodyText,
    rawReport: rawText,
  };
}

function findMember(members, memberId) {
  if (!Array.isArray(members) || typeof memberId !== 'string') return null;
  return members.find((m) => m && m.id === memberId) ?? null;
}

function isBlindReviewPairBlocked(independentReviewActive) {
  return Boolean(independentReviewActive);
}

/**
 * 校验成员是否有权向目标（单个或数组）发起 ask_peer。
 */
export function canAsk(members, fromMemberId, toMemberIds, { independentReviewActive = false } = {}) {
  const fromMember = findMember(members, fromMemberId);
  const targets = Array.isArray(toMemberIds) ? toMemberIds : [toMemberIds];
  if (!fromMember) {
    return {
      allowed: false,
      allowedTargets: [],
      denied: targets.map((to) => ({
        to,
        code: 'member_not_found',
        reason: `发起成员不在本委托名册中：${String(fromMemberId)}`,
      })),
    };
  }
  const allowSet = new Set(Array.isArray(fromMember.canAsk) ? fromMember.canAsk : []);
  const allowedTargets = [];
  const denied = [];
  for (const targetId of targets) {
    if (targetId === fromMemberId) {
      denied.push({ to: targetId, code: 'self_call', reason: '成员不能向自身发起 ask_peer。' });
      continue;
    }
    const toMember = findMember(members, targetId);
    if (!toMember) {
      denied.push({ to: targetId, code: 'member_not_found', reason: `目标成员不在本委托名册中：${String(targetId)}` });
      continue;
    }
    if (isBlindReviewPairBlocked(independentReviewActive)) {
      denied.push({ to: targetId, code: 'blind_review_blocked', reason: '独立盲审进行中，禁止盲审参与方临时互通。' });
      continue;
    }
    if (!allowSet.has(targetId)) {
      denied.push({ to: targetId, code: 'peer_not_authorized', reason: `成员 ${fromMemberId} 未获授权向 ${targetId} 发起 ask_peer。` });
      continue;
    }
    allowedTargets.push(targetId);
  }
  return {
    allowed: targets.length > 0 && denied.length === 0,
    allowedTargets,
    denied,
  };
}

/**
 * 校验成员是否有权向目标发起 handover 交棒。
 */
export function canHandover(members, fromMemberId, toMemberId, { independentReviewActive = false } = {}) {
  const fromMember = findMember(members, fromMemberId);
  if (!fromMember) {
    return { allowed: false, code: 'member_not_found', reason: `发起成员不在本委托名册中：${String(fromMemberId)}` };
  }
  if (toMemberId === fromMemberId) {
    return { allowed: false, code: 'self_call', reason: '成员不能向自身交棒。' };
  }
  const toMember = findMember(members, toMemberId);
  if (!toMember) {
    return { allowed: false, code: 'member_not_found', reason: `目标成员不在本委托名册中：${String(toMemberId)}` };
  }
  if (isBlindReviewPairBlocked(independentReviewActive)) {
    return { allowed: false, code: 'blind_review_blocked', reason: '独立盲审进行中，禁止盲审参与方交棒互通。' };
  }
  const allowSet = new Set(Array.isArray(fromMember.canHandover) ? fromMember.canHandover : []);
  if (!allowSet.has(toMemberId)) {
    return { allowed: false, code: 'peer_not_authorized', reason: `成员 ${fromMemberId} 未获授权向 ${toMemberId} 交棒。` };
  }
  return { allowed: true };
}

/**
 * 计算当前触发帖对应的协作深度（普通任务 0，ask 答疑 1+）。
 */
export function getPeerCallDepth(triggerPostOrDepth) {
  if (Number.isSafeInteger(triggerPostOrDepth) && triggerPostOrDepth >= 0) {
    return triggerPostOrDepth;
  }
  if (!triggerPostOrDepth || typeof triggerPostOrDepth !== 'object') {
    return 0;
  }
  const payload = triggerPostOrDepth.payload ?? triggerPostOrDepth;
  const rawDepth = payload?.peerDepth ?? payload?.depth;
  if (Number.isSafeInteger(rawDepth) && rawDepth >= 0) {
    return rawDepth;
  }
  if (triggerPostOrDepth.kind === 'ask') {
    return 1;
  }
  return 0;
}

/**
 * 判定当前深度是否允许继续发起深度受限的直连动作（深度固定为 1）。
 */
export function isPeerDepthAllowed(currentDepth, maxDepth = PEER_MAX_DEPTH) {
  const depth = getPeerCallDepth(currentDepth);
  return depth < maxDepth;
}

/**
 * 校验特定动作在当前深度下是否允许执行（答疑者不可再发起 ask_peer / handover）。
 */
export function checkPeerActionDepth(actionType, currentDepth, maxDepth = PEER_MAX_DEPTH) {
  if (actionType !== 'ask_peer' && actionType !== 'handover') {
    return { allowed: true };
  }
  const depth = getPeerCallDepth(currentDepth);
  if (depth >= maxDepth) {
    return {
      allowed: false,
      code: 'peer_depth_exceeded',
      reason: `直连协作深度已达上限（depth=${depth}, maxDepth=${maxDepth}），答疑者不可再发起 ${actionType}。`,
    };
  }
  return { allowed: true };
}

const EXPLICIT_APPROVE_RE = /(?:无需修改|不需要修改|不用修改|无须修改|approved|lgtm|looks\s+good|pass(?:ed)?\b)/i;
const EXPLICIT_REWORK_RE = /(?:需要修改|需要返工|必须修复|建议修改|待修改|不通过|存在\s*P[012]|blocker|changes?[_\s-]*requested|needs?[_\s-]*rework|needs?[_\s-]*changes|request(?:s|ed)?[_\s-]*changes|\brevise\b)/i;
const EXPLICIT_REJECT_VERDICT_RE = /(?:(?:verdict|decision|status|review|结论|判定|评审结果)\s*[:：]\s*reject(?:ed)?\b|^\s*(?:[-*]\s*)?(?:verdict\s*[:：]\s*)?reject(?:ed)?\s*[。.!]?$)/im;

/**
 * 统一从评审正文解析结构化结论（单一真相源，供结算落账、齐卷判定与历史缺 verdict 帖回退共用）。
 */
export function classifyReviewVerdict(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return null;
  // 先排除明确“无需修改”，避免子串误判
  const scrubbed = text.replace(/无需修改|不需要修改|不用修改|无须修改/g, '');
  if (EXPLICIT_REWORK_RE.test(scrubbed) || EXPLICIT_REJECT_VERDICT_RE.test(scrubbed)) return 'changes_requested';
  if (EXPLICIT_APPROVE_RE.test(text)) return 'approve';
  return null;
}

/**
 * 计算回合末动作的预算预扣额：
 * - ask_peer 问 N 人：预扣 N + 1（returnHold = 1 留给原发起者续跑）；
 * - handover：预扣 1；
 * - ask_human / complete：0。
 */
export function computeActionBudgetCost(action) {
  if (!action || typeof action !== 'object') {
    return { dispatchCost: 0, returnHold: 0, total: 0 };
  }
  if (action.action === 'ask_peer') {
    const n = Array.isArray(action.to) ? action.to.length : 1;
    return { dispatchCost: n, returnHold: 1, total: n + 1 };
  }
  if (action.action === 'handover') {
    return { dispatchCost: 1, returnHold: 0, total: 1 };
  }
  return { dispatchCost: 0, returnHold: 0, total: 0 };
}
