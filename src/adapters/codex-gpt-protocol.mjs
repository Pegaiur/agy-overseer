// Codex GPT 适配器协议层：常量、诚实配置观测、轮次解析与产物落盘辅助函数（已拆除策略/MCP 隔离/目录硬拦截）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContractError, ERROR_CODES, extractTextPreview } from '../shared/contract.mjs';
import { normalizeWinPath } from '../shared/paths.mjs';
import {
  SAFE_MODEL_DISPLAY_RE,
  isSameOrAncestorWin as isSameOrAncestorNormWin,
  pickNonEmptyString,
  truncateHeadTail,
} from '../shared/primitives.mjs';
import { isSinglePathSegment } from '../shared/worktree-retention.mjs';
import { sanitizeStderrText } from '../platform/codex-stdio.mjs';
import { wrapSourceContextSections } from './source-context.mjs';

export const TERMINAL_TURN_STATUSES = new Set(['completed', 'interrupted', 'failed']);
export const ACTIVE_TURN_STATUSES = new Set(['inProgress', 'in_progress', 'active', 'running', 'queued', 'pending']);
const ACTIVE_WRITER_ERR_RE = /\balready has an active writer\b/i;
const TIMEOUT_OR_UNKNOWN_ERR_RE = /\b(timed?\s*out|timeout|could not determine|unable to determine)\b/i;

export const RECONCILE_EXCERPT_MAX_BYTES = 4_096;
export const DEFAULT_IDLE_PROBE_MS = 900_000;
export const DEFAULT_MAX_SILENT_PROBES = 1;
export const DEFAULT_MAX_RUN_MS = 7_200_000;
export const DEFAULT_RPC_TIMEOUT_MS = 20_000;
export const DEFAULT_RECONCILE_TIMEOUT_MS = 15_000;
export const DEFAULT_ARCHIVE_TIMEOUT_MS = 8_000;

export function hasExplicitNullField(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.hasOwn(obj, key) && obj[key] === null);
}

export function readOptionalBindingScalar(primaryObj, secondaryObj, key) {
  const val = pickNonEmptyString(primaryObj?.[key], secondaryObj?.[key]);
  if (val !== null) return val;
  if (hasExplicitNullField(primaryObj, key) || hasExplicitNullField(secondaryObj, key)) {
    return null;
  }
  return undefined;
}

function summarizePolicyScalar(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    for (const key of ['type', 'mode', 'policy', 'kind', 'reviewer']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
  }
  return null;
}

/** 从 Codex thread/start 或 thread/resume 响应提取可诚实披露的 observed 配置字段（零硬阻断）。 */
export function extractObservedCodexPolicy(res) {
  if (!res || typeof res !== 'object') return {};
  const thread = res.thread && typeof res.thread === 'object' ? res.thread : {};
  const sandbox =
    summarizePolicyScalar(res.sandbox) ??
    summarizePolicyScalar(thread.sandbox) ??
    summarizePolicyScalar(res.sandboxPolicy) ??
    summarizePolicyScalar(thread.sandboxPolicy);
  const approvalPolicy =
    summarizePolicyScalar(res.approvalPolicy) ??
    summarizePolicyScalar(thread.approvalPolicy);
  const approvalsReviewer =
    summarizePolicyScalar(res.approvalsReviewer) ??
    summarizePolicyScalar(thread.approvalsReviewer);
  return {
    ...(sandbox ? { sandbox } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
  };
}

export function sanitizeReroutedModel(value) {
  const s = pickNonEmptyString(value);
  if (!s || /[\x00-\x1f\x7f]/.test(s) || !SAFE_MODEL_DISPLAY_RE.test(s)) {
    return null;
  }
  return s;
}

export function truncateUtf8Bytes(text, maxBytes = RECONCILE_EXCERPT_MAX_BYTES) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { excerpt: str, truncated: false };
  let bytes = 0;
  let endIdx = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIdx += ch.length;
  }
  return { excerpt: str.slice(0, endIdx), truncated: true };
}

export function sanitizeText(text, maxLen = 200) {
  const cleaned = sanitizeStderrText(text).replace(/\s+/g, ' ').trim();
  return truncateHeadTail(cleaned, maxLen);
}

export function isThreadBusy(threadObj) {
  if (!threadObj || typeof threadObj !== 'object') return false;
  if (threadObj.status === 'active' || threadObj.status?.type === 'active' || threadObj.activeTurnId || threadObj.activeWriter) return true;
  return Array.isArray(threadObj.turns) && threadObj.turns.some((t) => ACTIVE_TURN_STATUSES.has(t?.status));
}

export function isActiveWriterError(err) {
  const msg = String(err?.rpcError?.message || err?.message || '');
  return ACTIVE_WRITER_ERR_RE.test(msg) && !TIMEOUT_OR_UNKNOWN_ERR_RE.test(msg);
}

export function isSameOrAncestorWin(ancestor, target) {
  try {
    return isSameOrAncestorNormWin(normalizeWinPath(ancestor), normalizeWinPath(target));
  } catch { return false; }
}

export function isAgentMessage(item) { return item?.type === 'agentMessage' || item?.type === 'agent_message'; }

function extractAgentItemText(item) {
  if (typeof item?.text === 'string') return item.text;
  if (!Array.isArray(item?.content)) return '';
  return item.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
}

function explicitPhase(item) { return typeof item?.phase === 'string' && item.phase.trim() ? item.phase.trim() : null; }

export function normalizeAgentItems(items) {
  const byId = new Map();
  const anonymous = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isAgentMessage(item)) continue;
    const id = typeof item.id === 'string' && item.id ? item.id : null;
    const phase = explicitPhase(item);
    const text = extractAgentItemText(item);
    if (!id) { anonymous.push({ type: 'agentMessage', ...(phase ? { phase } : {}), text }); continue; }
    const prev = byId.get(id);
    if (!prev) { byId.set(id, { id, type: 'agentMessage', ...(phase ? { phase } : {}), text }); continue; }
    const nextText = !text.trim() ? prev.text : (!prev.text.trim() || text.length >= prev.text.length ? text : prev.text);
    byId.set(id, { id, type: 'agentMessage', phase: phase ?? prev.phase, text: nextText });
  }
  return [...byId.values(), ...anonymous];
}

export function extractTurnText(turn, items) {
  const sourceItems = Array.isArray(items) ? items : (Array.isArray(turn?.items) ? turn.items : []);
  const agentItems = normalizeAgentItems(sourceItems).map((item) => ({ phase: explicitPhase(item), text: extractAgentItemText(item) }));
  if (agentItems.some((e) => e.phase !== null)) {
    const finals = agentItems.filter((e) => (e.phase === 'final_answer' || e.phase === 'finalAnswer') && e.text.trim());
    return finals.length > 0 ? finals.map((e) => e.text).join('\n\n') : '';
  }
  if (typeof turn?.outputText === 'string' && turn.outputText.trim()) return turn.outputText;
  return agentItems.filter((e) => e.text.trim()).map((e) => e.text).join('\n\n');
}

export function buildNaturalPrompt(spec, sourceContext) {
  const wrappedSource = wrapSourceContextSections(sourceContext);
  if (typeof spec.rawPrompt === 'string' && spec.rawPrompt.trim().length > 0) {
    const raw = spec.rawPrompt.trim();
    return wrappedSource ? `${wrappedSource}\n\n${raw}` : raw;
  }
  const userPrompt = String(spec.input?.prompt || '').trim();
  if (!wrappedSource) return userPrompt;
  return `${wrappedSource}\n\n${userPrompt}`;
}

export async function writeReportArtifact(spec, rawText) {
  if (!isSinglePathSegment(spec?.runId)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'runId 非法，拒绝写入越界报告产物。');
  }
  const hasExplicitRunsDir = typeof spec.runsDir === 'string' && spec.runsDir.trim().length > 0;
  const runsRootRaw = hasExplicitRunsDir ? spec.runsDir.trim() : path.join(os.tmpdir(), 'agy-overseer-runs');
  const isWinStyle = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(runsRootRaw);
  const pathMod = isWinStyle ? path.win32 : path;
  const runsRoot = isWinStyle ? normalizeWinPath(runsRootRaw) : path.resolve(runsRootRaw);
  const runDirRaw = pathMod.join(runsRoot, spec.runId);
  const runDir = isWinStyle ? normalizeWinPath(runDirRaw) : path.resolve(runDirRaw);
  const withinRunsRoot = isWinStyle
    ? isSameOrAncestorNormWin(runsRoot, runDir) && runDir.toLowerCase() !== runsRoot.toLowerCase()
    : (runDir !== runsRoot && runDir.startsWith(runsRoot.endsWith(path.sep) ? runsRoot : `${runsRoot}${path.sep}`));
  if (!withinRunsRoot) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '报告目录超出 runsDir 边界，已拒绝写入。');
  }
  await fs.promises.mkdir(runDir, { recursive: true });
  const reportPathRaw = pathMod.join(runDir, 'report.md');
  const reportPath = isWinStyle ? normalizeWinPath(reportPathRaw) : path.resolve(reportPathRaw);
  await fs.promises.writeFile(reportPath, rawText, 'utf8');
  return { reportPath, reportBytes: Buffer.byteLength(rawText, 'utf8') };
}

/** 从 turns 数组中查找原始目标 turn（保留 inProgress / active 等非终态）。 */
export function findTargetTurn(turns, targetTurnId) {
  if (!Array.isArray(turns) || typeof targetTurnId !== 'string' || !targetTurnId) return null;
  return turns.find((t) => t?.id === targetTurnId) || null;
}

export function parseThreadRead(readRes, expectedThreadId) {
  if (!readRes || typeof readRes !== 'object') return null;
  const thread = readRes.thread && typeof readRes.thread === 'object' ? readRes.thread : readRes;
  const returnedThreadId = thread?.id || readRes.threadId || null;
  if (expectedThreadId && returnedThreadId !== expectedThreadId) return null;
  const hasTurnsArray = Array.isArray(thread?.turns) || Array.isArray(readRes.turns);
  const turns = [
    ...(Array.isArray(thread?.turns) ? thread.turns : []),
    ...(Array.isArray(readRes.turns) ? readRes.turns : []),
    ...(readRes.turn ? [readRes.turn] : []),
  ];
  return { thread, threadId: returnedThreadId, turns, hasTurnsArray };
}

export function isTurnConfirmedActive(readInfo, targetTurnId) {
  if (!readInfo) return false;
  const { turn, thread } = readInfo;
  if (turn) {
    if (TERMINAL_TURN_STATUSES.has(turn.status)) return false;
    if (ACTIVE_TURN_STATUSES.has(turn.status)) return true;
  }
  if (thread && typeof thread === 'object' && thread.activeTurnId && thread.activeTurnId === targetTurnId) {
    return true;
  }
  return false;
}

export function isActivityMethod(method) {
  if (typeof method !== 'string' || !method) return false;
  return (
    method.startsWith('item/') ||
    method.startsWith('plan/') ||
    method.startsWith('autoApprovalReview/') ||
    method === 'model/rerouted' ||
    method === 'turn/plan/updated' ||
    method === 'turn/diff/updated' ||
    method === 'turn/started' ||
    method === 'turn/steered' ||
    method === 'turn/completed' ||
    /delta|plan|autoApprovalReview/i.test(method)
  );
}

export function formatThreadStatus(thread) {
  if (!thread || typeof thread !== 'object') return 'unknown';
  if (typeof thread.status === 'string' && thread.status.trim()) return thread.status.trim();
  if (typeof thread.status?.type === 'string' && thread.status.type.trim()) return thread.status.type.trim();
  return 'unknown';
}

function extractProjectId(p) { return p?.id || p?.projectId || null; }

function extractProjectRoots(p) {
  const roots = [];
  for (const r of (Array.isArray(p?.roots) ? p.roots : [])) {
    const root = typeof r === 'string' ? r : (r?.path || r?.root);
    if (typeof root === 'string' && root.trim()) roots.push(root.trim());
  }
  for (const cand of [p?.root, p?.rootPath, p?.path, p?.cwd]) if (typeof cand === 'string' && cand.trim()) roots.push(cand.trim());
  return roots;
}

export async function resolveDesktopProject(conn, project, rpcTimeoutMs) {
  const allProjects = [];
  let cursor;
  try {
    do {
      const res = await conn.request('project/list', cursor ? { cursor } : {}, rpcTimeoutMs);
      const page = res?.data || res?.projects || res?.items || [];
      if (Array.isArray(page)) allProjects.push(...page);
      cursor = res?.nextCursor || null;
    } while (cursor);
  } catch (err) {
    if (project.desktopProjectId) {
      return {
        ok: true,
        desktopProjectId: null,
        notice: '无法核验指定的 desktopProjectId（' + err.message + '），已按当前目录直接启动。',
      };
    }
    return { ok: true, desktopProjectId: null, notice: 'Codex Desktop 未提供项目列表，已按当前目录直接启动。' };
  }
  const normTarget = normalizeWinPath(project.root).toLowerCase();
  if (project.desktopProjectId) {
    const explicit = allProjects.find((p) => extractProjectId(p) === project.desktopProjectId);
    if (explicit) {
      return { ok: true, desktopProjectId: extractProjectId(explicit), notice: null };
    }
    return {
      ok: true,
      desktopProjectId: null,
      notice: '未在 Codex Desktop 匹配到 desktopProjectId(' + project.desktopProjectId + ')，已按当前目录直接启动。',
    };
  }
  let best = null;
  let bestLen = -1;
  for (const p of allProjects) {
    const pid = extractProjectId(p);
    if (!pid) continue;
    for (const rawRoot of extractProjectRoots(p)) {
      let normRoot;
      try { normRoot = normalizeWinPath(rawRoot).toLowerCase(); } catch { continue; }
      if (normRoot === normTarget) return { ok: true, desktopProjectId: pid, notice: null };
      if (isSameOrAncestorWin(rawRoot, project.root) && normRoot.length > bestLen) { best = { id: pid, name: p?.name || pid }; bestLen = normRoot.length; }
    }
  }
  if (best) return { ok: true, desktopProjectId: best.id, notice: '已归组至 Codex Desktop 父项目（' + best.name + '），实际工作目录仍为 ' + project.root + '。' };
  return { ok: true, desktopProjectId: null, notice: 'Codex Desktop 未匹配到已注册项目，已按当前目录直接启动（侧栏归组可能未显示）。' };
}

export function checkThreadContinuity(parsedRead, stageLabel, { expectedLastTurnId, expectEmptyThreadHistory }) {
  if (!parsedRead) {
    return {
      ok: false,
      activityText: `${stageLabel}无法解析当前协作线程轮次，已停止投递`,
      message: `${stageLabel} thread/read 响应非法或线程标识不匹配，已停止投递。`,
    };
  }
  if (expectEmptyThreadHistory) {
    if (!parsedRead.hasTurnsArray) {
      return {
        ok: false,
        activityText: `${stageLabel}无法证明专属空线程历史为空，已停止投递`,
        message: `${stageLabel} thread/read 未返回 turns 数组，无法核验已绑定空线程未被外部使用，已停止投递。`,
      };
    }
    if (parsedRead.turns.length > 0) {
      const latestId = parsedRead.turns.at(-1)?.id ?? 'unknown';
      return {
        ok: false,
        activityText: `${stageLabel}检测到专属空线程已存在外部轮次，已停止投递`,
        message: `${stageLabel}检测到已绑定但尚无首轮的专属线程已有 ${parsedRead.turns.length} 条外部历史轮次（最新 ${latestId}），已停止投递。`,
      };
    }
    return { ok: true };
  }
  const latestTurnId = parsedRead.turns.at(-1)?.id ?? null;
  if (latestTurnId !== expectedLastTurnId) {
    return {
      ok: false,
      activityText: `${stageLabel}检测到专属线程存在外部新轮次活动，已停止投递`,
      message: `${stageLabel}专属线程最新轮次（${String(latestTurnId || 'none')}）与预期（${expectedLastTurnId}）不一致，疑似外部人工插话，已停止投递。`,
    };
  }
  return { ok: true };
}

export function formatReconcileFallbackPreview(text, maxLen = 140) {
  return text.trim() ? extractTextPreview(text, maxLen) : '';
}
