// v3.0 回执等待闭环纯契约模块：零 Node I/O、零副作用，单向依赖 contract.mjs 与 wait-schema.mjs。
// 注意：MCP_WAIT_OPS（'wait' / 'submit_wait'）仅在 MCP 层编排，严禁作为 Sidecar /v1/call 的 IPC op。
import {
  ContractError,
  ERROR_CODES,
  SUBMIT_WAIT_RESULT_SCHEMA,
  TERMINAL_RUN_STATUSES,
  WAIT_INPUT_SCHEMA,
  WAIT_RESULT_SCHEMA,
  WAIT_TOOL_DEFS,
  parseInput,
} from './contract.mjs';
import { isPlainObject } from './primitives.mjs';
import {
  MCP_WAIT_OPS,
  MCP_WAIT_READ_OPS,
  MCP_WAIT_WRITE_OPS,
  WAIT_DEFAULT_TIMEOUT_SEC,
  WAIT_FINAL_VERIFY_GRACE_MS,
  WAIT_HARD_BUDGET_MS,
  WAIT_MAX_ALIASES,
  WAIT_MAX_RAW_REFS,
  WAIT_MAX_RESPONSE_BYTES,
  WAIT_MAX_TIMEOUT_SEC,
  WAIT_MAX_UNIQUE_TARGETS,
  WAIT_MIN_TIMEOUT_SEC,
  WAIT_MODES,
  WAIT_SLOW_TICK_MS,
  WAIT_STATES,
  buildWaitToolDefs,
} from './wait-schema.mjs';

export {
  MCP_WAIT_OPS,
  MCP_WAIT_READ_OPS,
  MCP_WAIT_WRITE_OPS,
  SUBMIT_WAIT_RESULT_SCHEMA,
  WAIT_DEFAULT_TIMEOUT_SEC,
  WAIT_FINAL_VERIFY_GRACE_MS,
  WAIT_HARD_BUDGET_MS,
  WAIT_INPUT_SCHEMA,
  WAIT_MAX_ALIASES,
  WAIT_MAX_RAW_REFS,
  WAIT_MAX_RESPONSE_BYTES,
  WAIT_MAX_TIMEOUT_SEC,
  WAIT_MAX_UNIQUE_TARGETS,
  WAIT_MIN_TIMEOUT_SEC,
  WAIT_MODES,
  WAIT_RESULT_SCHEMA,
  WAIT_SLOW_TICK_MS,
  WAIT_STATES,
  WAIT_TOOL_DEFS,
  buildWaitToolDefs,
};

const WAIT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WAIT_SEG_DIGITS_RE = /^[1-9][0-9]*$/;
export const SIGNAL_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
export const MAX_SIGNAL_BYTES = 512;
export const WAKE_SIGNAL_STATUSES = Object.freeze([...TERMINAL_RUN_STATUSES, 'waiting', 'awaiting_human']);
const WAKE_SIGNAL_STATUS_SET = new Set(WAKE_SIGNAL_STATUSES);

/**
 * 校验终态唤醒信号标识（runId / waitId）是否安全合法。
 */
export function isValidSignalId(signalId) {
  return typeof signalId === 'string' && SIGNAL_ID_RE.test(signalId) && !signalId.includes('..');
}

/**
 * 校验信号状态是否属于可唤醒状态集合（终态、waiting 或 awaiting_human）。
 */
export function isWakeSignalStatus(status) {
  return typeof status === 'string' && WAKE_SIGNAL_STATUS_SET.has(status);
}

/**
 * 解析并校验 v1 终态唤醒信号 JSON 文本（4 字段白名单口径）；合法返回原对象，否则返回 null。
 */
export function parseSignalJsonV1(rawText, expectedId) {
  if (typeof rawText !== 'string' || !isValidSignalId(expectedId)) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (
    !isPlainObject(parsed) ||
    parsed.v !== 1 ||
    parsed.runId !== expectedId ||
    !isWakeSignalStatus(parsed.status) ||
    !Number.isSafeInteger(parsed.endedAt)
  ) {
    return null;
  }
  return parsed;
}

function invalid(message) {
  throw new ContractError(ERROR_CODES.INVALID_INPUT, message);
}

function assertClosedKeys(obj, allowedKeys, label) {
  if (!isPlainObject(obj)) {
    invalid(`${label} 必须是 JSON 对象。`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      invalid(`${label} 包含未授权字段：${key}`);
    }
  }
}

function parseWaitIdString(value, label, maxLen = 256) {
  if (typeof value !== 'string') {
    invalid(`${label} 必须为非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    invalid(`${label} 长度必须在 1..${maxLen} 字符之间。`);
  }
  if (trimmed !== value || WAIT_CONTROL_CHAR_RE.test(value) || /\s/.test(value)) {
    invalid(`${label} 不能包含空白或控制字符。`);
  }
  return trimmed;
}

function parseWaitTimeoutSec(rawValue, label = 'timeoutSec') {
  if (rawValue === undefined) {
    return WAIT_DEFAULT_TIMEOUT_SEC;
  }
  if (
    !Number.isSafeInteger(rawValue) ||
    rawValue < WAIT_MIN_TIMEOUT_SEC ||
    rawValue > WAIT_MAX_TIMEOUT_SEC
  ) {
    invalid(`${label} 必须是 ${WAIT_MIN_TIMEOUT_SEC}..${WAIT_MAX_TIMEOUT_SEC} 之间的整数。`);
  }
  return rawValue;
}

/**
 * 解析委托 Case 段级 waitId（格式：<caseId>.s<segment>，segment 为正安全整数且无前导零）。
 */
export function parseWaitId(rawWaitId) {
  if (typeof rawWaitId !== 'string' || rawWaitId.length === 0 || rawWaitId.length > 280) {
    return null;
  }
  if (WAIT_CONTROL_CHAR_RE.test(rawWaitId) || /\s/.test(rawWaitId)) {
    return null;
  }
  const markerIdx = rawWaitId.lastIndexOf('.s');
  if (markerIdx <= 0 || markerIdx + 2 >= rawWaitId.length) {
    return null;
  }
  const caseId = rawWaitId.slice(0, markerIdx);
  const segText = rawWaitId.slice(markerIdx + 2);
  if (!WAIT_SEG_DIGITS_RE.test(segText)) {
    return null;
  }
  const segment = Number(segText);
  if (!Number.isSafeInteger(segment) || segment < 1) {
    return null;
  }
  return { caseId, segment };
}

/**
 * 计算三层单调截止线（统一基于 performance.now() 单调时钟）：
 * - waitDeadlineMs = entryMonoMs + timeoutSec * 1000
 * - hardDeadlineMs = entryMonoMs + 640_000（较宿主 660s 留 >= 20s 余量）
 * - finalVerifyDeadlineMs = Math.min(waitDeadlineMs + 30_000, hardDeadlineMs)
 */
export function computeWaitBudgets(
  entryMonoMs,
  timeoutSec = WAIT_DEFAULT_TIMEOUT_SEC,
  { hardBudgetMs = WAIT_HARD_BUDGET_MS, finalVerifyGraceMs = WAIT_FINAL_VERIFY_GRACE_MS } = {},
) {
  const safeTimeout = parseWaitTimeoutSec(timeoutSec, 'timeoutSec');
  const waitDeadlineMs = entryMonoMs + safeTimeout * 1000;
  const hardDeadlineMs = entryMonoMs + hardBudgetMs;
  const finalVerifyDeadlineMs = Math.min(waitDeadlineMs + finalVerifyGraceMs, hardDeadlineMs);
  return {
    entryMonoMs,
    timeoutSec: safeTimeout,
    waitDeadlineMs,
    hardDeadlineMs,
    finalVerifyDeadlineMs,
  };
}

/**
 * 计算距离截止线的剩余毫秒数（调用方若 <= 0 必须立即停手，严禁 Math.max(1, remainingMs)）。
 */
export function remainingBudgetMs(deadlineMs, nowMonoMs) {
  return deadlineMs - nowMonoMs;
}

/**
 * 解析并规范化 overseer_wait 封闭输入：
 * - 至少提供 targets 或 requestIds 其一，显式传入空数组统一拒报；
 * - 原始引用数（targets.length + requestIds.length）必须在 1..64；
 * - 去重后目标数必须在 1..32；
 * - 委托 Case 若同时传 waitId 与 segment 必须一致；省略段号时在运行时锁定入口段。
 */
export function parseWaitInput(raw) {
  assertClosedKeys(raw, ['targets', 'requestIds', 'mode', 'timeoutSec'], 'wait');

  const mode = raw.mode === undefined ? 'any' : raw.mode;
  if (typeof mode !== 'string' || !WAIT_MODES.includes(mode)) {
    invalid(`wait.mode 取值非法：${String(raw.mode)}`);
  }
  const timeoutSec = parseWaitTimeoutSec(raw.timeoutSec, 'wait.timeoutSec');

  const hasTargets = raw.targets !== undefined;
  const hasRequestIds = raw.requestIds !== undefined;
  if (!hasTargets && !hasRequestIds) {
    invalid('wait 必须至少提供 targets 或 requestIds 其一。');
  }

  let rawTargets = [];
  if (hasTargets) {
    if (!Array.isArray(raw.targets) || raw.targets.length < 1) {
      invalid('wait.targets 必须为非空数组。');
    }
    rawTargets = raw.targets;
  }

  let rawRequestIds = [];
  if (hasRequestIds) {
    if (!Array.isArray(raw.requestIds) || raw.requestIds.length < 1) {
      invalid('wait.requestIds 必须为非空数组。');
    }
    rawRequestIds = raw.requestIds;
  }

  const rawTotal = rawTargets.length + rawRequestIds.length;
  if (rawTotal < 1 || rawTotal > WAIT_MAX_RAW_REFS) {
    invalid(`wait 原始目标总数必须在 1..${WAIT_MAX_RAW_REFS} 之间（当前 ${rawTotal}）。`);
  }

  const targets = [];
  const requestIds = [];
  const seenKeys = new Set();

  for (let i = 0; i < rawTargets.length; i += 1) {
    const item = rawTargets[i];
    const label = `wait.targets[${i}]`;
    if (!isPlainObject(item)) {
      invalid(`${label} 必须是 JSON 对象。`);
    }
    if (item.kind === 'run') {
      assertClosedKeys(item, ['kind', 'runId'], label);
      const runId = parseWaitIdString(item.runId, `${label}.runId`);
      const key = `run:${runId}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        targets.push({ kind: 'run', runId });
      }
      continue;
    }
    if (item.kind === 'case') {
      assertClosedKeys(item, ['kind', 'caseId', 'waitId', 'segment'], label);
      const caseId = parseWaitIdString(item.caseId, `${label}.caseId`);
      let segment;
      let waitId;

      if (item.segment !== undefined) {
        if (!Number.isSafeInteger(item.segment) || item.segment < 1) {
          invalid(`${label}.segment 必须是 >= 1 的安全整数。`);
        }
        segment = item.segment;
      }
      if (item.waitId !== undefined) {
        const rawWait = parseWaitIdString(item.waitId, `${label}.waitId`, 280);
        const parsedWait = parseWaitId(rawWait);
        if (!parsedWait || parsedWait.caseId !== caseId) {
          invalid(`${label}.waitId 与 caseId 不匹配或格式非法：${rawWait}`);
        }
        if (segment !== undefined && segment !== parsedWait.segment) {
          invalid(`${label}.waitId（阶段 ${parsedWait.segment}）与 segment（${segment}）不一致。`);
        }
        segment = parsedWait.segment;
        waitId = rawWait;
      } else if (segment !== undefined) {
        waitId = `${caseId}.s${segment}`;
      }

      const key = segment !== undefined ? `case:${caseId}:s${segment}` : `case:${caseId}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        targets.push({
          kind: 'case',
          caseId,
          ...(segment !== undefined ? { waitId, segment } : {}),
        });
      }
      continue;
    }
    invalid(`${label}.kind 必须为 "run" 或 "case"。`);
  }

  for (let i = 0; i < rawRequestIds.length; i += 1) {
    const reqId = parseWaitIdString(rawRequestIds[i], `wait.requestIds[${i}]`);
    const key = `req:${reqId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      requestIds.push(reqId);
    }
  }

  const uniqueTotal = targets.length + requestIds.length;
  if (uniqueTotal < 1 || uniqueTotal > WAIT_MAX_UNIQUE_TARGETS) {
    invalid(`wait 去重后目标总数必须在 1..${WAIT_MAX_UNIQUE_TARGETS} 之间（当前 ${uniqueTotal}）。`);
  }

  const out = { mode, timeoutSec };
  if (targets.length > 0) out.targets = targets;
  if (requestIds.length > 0) out.requestIds = requestIds;
  return out;
}

/**
 * 解析并规范化 overseer_submit_wait 封闭输入：
 * - 仅允许 dispatch 与 case(start|resume) 三分支，各支附加可选 timeoutSec（1..600，默认 300）；
 * - 严禁 case pause/close/release，命中直接抛 INVALID_INPUT（零 IPC）。
 */
export function parseSubmitWaitInput(raw, options = undefined) {
  if (!isPlainObject(raw)) {
    invalid('submit_wait 入参必须是 JSON 对象。');
  }
  const timeoutSec = parseWaitTimeoutSec(raw.timeoutSec, 'submit_wait.timeoutSec');
  const innerRaw = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'timeoutSec') {
      innerRaw[k] = v;
    }
  }

  if (Object.hasOwn(innerRaw, 'action')) {
    if (innerRaw.action === 'pause' || innerRaw.action === 'close' || innerRaw.action === 'release') {
      invalid('overseer_submit_wait 严禁执行 case pause / close / release，请改用 overseer_case。');
    }
    if (innerRaw.action !== 'start' && innerRaw.action !== 'resume') {
      invalid(`overseer_submit_wait 仅允许 case action 为 start 或 resume：${String(innerRaw.action)}`);
    }
    const innerInput = parseInput('case', innerRaw);
    return { targetOp: 'case', innerInput, timeoutSec };
  }

  const innerInput = parseInput('dispatch', innerRaw, options ?? { deferSlotAdapterValidation: true });
  return { targetOp: 'dispatch', innerInput, timeoutSec };
}

/**
 * 按契约构造合法的 nextWait（仅收去重后 state === 'pending' 项；委托 Case 项锁段号；保留原请求 mode）。
 */
export function buildNextWait(entries, { mode = 'any', timeoutSec = WAIT_DEFAULT_TIMEOUT_SEC } = {}) {
  const safeMode = WAIT_MODES.includes(mode) ? mode : 'any';
  const safeTimeout = parseWaitTimeoutSec(timeoutSec, 'nextWait.timeoutSec');
  const targets = [];
  const seenKeys = new Set();

  for (const entry of entries || []) {
    if (!entry || entry.state !== 'pending') {
      continue;
    }
    if (entry.nextKind === 'run' && typeof entry.runId === 'string' && entry.runId.length > 0) {
      const key = `run:${entry.runId}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        targets.push({ kind: 'run', runId: entry.runId });
      }
    } else if (
      entry.nextKind === 'case' &&
      typeof entry.caseId === 'string' &&
      entry.caseId.length > 0 &&
      Number.isSafeInteger(entry.targetSegment) &&
      entry.targetSegment >= 1
    ) {
      const key = `case:${entry.caseId}:s${entry.targetSegment}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        targets.push({
          kind: 'case',
          caseId: entry.caseId,
          waitId: `${entry.caseId}.s${entry.targetSegment}`,
          segment: entry.targetSegment,
        });
      }
    }
    if (targets.length >= WAIT_MAX_UNIQUE_TARGETS) {
      break;
    }
  }

  if (targets.length === 0) {
    return null;
  }

  return {
    tool: 'overseer_wait',
    arguments: {
      targets,
      mode: safeMode,
      timeoutSec: safeTimeout,
    },
  };
}
