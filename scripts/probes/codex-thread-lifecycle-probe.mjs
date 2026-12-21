// Codex app-server 线程生命周期实机探针（5 阶段：0 线程能力探测、ephemeral 全周期与跨连接验证、
// threadSource 枚举、单持久化线程续聊/改名/归档/归档后只读验证及 finally 保底清理）。
// 副作用与使用边界声明：
// - 本脚本会启动并连接本地 Codex app-server，创建真实临时与持久化线程、发送真实模型回合、可能消耗模型额度，
//   并将脱敏后的结构化报告写入 `dev-temp/codex-thread-lifecycle-probe-report.json`；
// - 本脚本不修改 `~/.codex` 配置文件，且在 finally 中尽力归档测试线程，但仍会在本地 Codex 后端留下已归档测试线程记录；
// - 仅限开发者在本地手动验证（`node scripts/live.mjs probe-script scripts/probes/codex-thread-lifecycle-probe.mjs`），严禁纳入 CI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConnect, extractTurnText, resolveCodexExe } from '../../src/adapters/codex-gpt.mjs';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { normalizeWinPath } from '../../src/shared/paths.mjs';
import { redactSensitiveText } from '../../src/shared/primitives.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REPORT_PATH = path.join(REPO_ROOT, 'dev-temp', 'codex-thread-lifecycle-probe-report.json');

const RPC_TIMEOUT_MS = 15_000;
const TURN_TIMEOUT_MS = 45_000;
const MAX_MCP_PAGES = 20;
const NONEXISTENT_PROBE_THREAD_ID = 'nonexistent-probe-id-0000';
const PROBE_PROMPT =
  'Reply with exactly one token: PROBE_OK. Do not call any tools, shell commands, or file operations.';
const BASE_POLICY = Object.freeze({
  sandbox: 'workspace-write',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
});

function sanitizeText(raw, maxLen = 400) {
  return redactSensitiveText(raw).slice(0, maxLen);
}

function summarizeError(err) {
  return {
    message: sanitizeText(err?.message || err),
    rpcCode: typeof err?.rpcError?.code === 'number' ? err.rpcError.code : null,
    rpcMessage: typeof err?.rpcError?.message === 'string' ? sanitizeText(err.rpcError.message) : null,
    code: typeof err?.code === 'string' ? err.code : null,
  };
}

function sortedKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.keys(obj).sort();
}

function extractMcpServers(res) {
  for (const key of ['data', 'servers', 'items']) {
    if (Array.isArray(res?.[key])) return res[key];
  }
  return null;
}

function extractToolNames(server) {
  if (!server || typeof server !== 'object') return [];
  if (Array.isArray(server.toolNames)) return server.toolNames;
  if (Array.isArray(server.tools)) {
    return server.tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
  }
  if (server.tools && typeof server.tools === 'object') return Object.keys(server.tools);
  return [];
}

function checkDispatchIsolation(servers) {
  const violations = [];
  for (const s of servers) {
    const name = String(s?.name || s?.serverName || '');
    const toolNames = extractToolNames(s);
    const toolCount = typeof s?.toolCount === 'number' ? s.toolCount : toolNames.length;
    const forbidden = /codex[_-]?dispatch|overseer/i.test(name);
    if (forbidden && (s?.toolsError || s?.error || s?.status === 'error')) {
      violations.push({ server: name, reason: 'tools_enumeration_error' });
    } else if (forbidden && toolCount > 0) {
      violations.push({ server: name, toolCount, toolNames });
    } else {
      const badTools = toolNames.filter((t) => /^(codex_dispatch|overseer_)/i.test(t));
      if (badTools.length > 0) {
        violations.push({ server: name || 'unknown', toolCount: badTools.length, toolNames: badTools });
      }
    }
  }
  return violations;
}

function extractThreadListItems(res) {
  for (const key of ['data', 'threads', 'items']) {
    if (Array.isArray(res?.[key])) return res[key];
  }
  return null;
}

function extractThreadObj(res) {
  if (!res || typeof res !== 'object') return {};
  return res.thread && typeof res.thread === 'object' ? res.thread : res;
}

function extractThreadId(res) {
  const t = extractThreadObj(res);
  const id = t?.id ?? res?.threadId ?? null;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
}

function sameDirWin(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  try {
    return normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase();
  } catch {
    return false;
  }
}

/** 仅提取脱敏后的 thread/list 结构与探针自身线程命中情况，严禁导出任何用户生产线程正文、标题或 ID。 */
function summarizeThreadList(res, targetThreadId = null) {
  const items = extractThreadListItems(res);
  let found = null;
  let matchedSummary = null;
  if (targetThreadId && Array.isArray(items)) {
    const hit = items.find((item) => (item?.id ?? item?.threadId) === targetThreadId) || null;
    found = Boolean(hit);
    if (hit) {
      matchedSummary = {
        keys: sortedKeys(hit),
        name: typeof hit.name === 'string' ? hit.name : (typeof hit.title === 'string' ? hit.title : null),
        ephemeral: typeof hit.ephemeral === 'boolean' ? hit.ephemeral : null,
        archived: typeof hit.archived === 'boolean' ? hit.archived : null,
        source: hit.threadSource ?? hit.source ?? null,
      };
    }
  }
  return {
    ok: true,
    topLevelKeys: sortedKeys(res),
    itemCount: Array.isArray(items) ? items.length : null,
    sampleItemKeys: Array.isArray(items) && items[0] ? sortedKeys(items[0]) : [],
    hasNextCursor: Boolean(res?.nextCursor),
    ...(targetThreadId ? { found, matchedSummary } : {}),
  };
}

function summarizeThreadRead(res, expectedThreadId, probeCwd) {
  const thread = extractThreadObj(res);
  const returnedId = extractThreadId(res);
  const turns = Array.isArray(thread?.turns)
    ? thread.turns
    : (Array.isArray(res?.turns) ? res.turns : []);
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestText = latestTurn ? extractTurnText(latestTurn, latestTurn.items) : '';
  return {
    ok: true,
    idMatches: expectedThreadId ? returnedId === expectedThreadId : Boolean(returnedId),
    topLevelKeys: sortedKeys(res),
    threadKeys: sortedKeys(thread),
    name: typeof thread?.name === 'string' ? thread.name : (typeof thread?.title === 'string' ? thread.title : null),
    ephemeral: typeof thread?.ephemeral === 'boolean' ? thread.ephemeral : null,
    archived: typeof thread?.archived === 'boolean' ? thread.archived : null,
    source: thread?.threadSource ?? thread?.source ?? null,
    cwdMatchesProbe: sameDirWin(thread?.cwd ?? res?.cwd ?? null, probeCwd),
    turnCount: turns.length,
    latestTurnStatus: typeof latestTurn?.status === 'string' ? latestTurn.status : null,
    latestReplyMatchedProbeOk: latestText.includes('PROBE_OK'),
  };
}

/** 与 codex-gpt.mjs 保持一致的无头 serverRequest 自动拒绝处理器。 */
function handleServerRequest(req, seenMethods) {
  const method = String(req?.method || '');
  seenMethods.push(method);
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    return { result: { decision: 'decline' } };
  }
  if (method === 'item/permissions/requestApproval') {
    return { result: { permissions: {}, scope: 'turn' } };
  }
  if (method === 'item/tool/requestUserInput') {
    return { result: { answers: {} } };
  }
  if (method === 'mcpServer/elicitation/request') {
    return { result: { action: 'decline', content: null } };
  }
  if (method === 'item/tool/call') {
    return { result: { contentItems: [], success: false } };
  }
  return { error: { code: -32601, message: 'Unsupported server request: ' + method } };
}

function eventTurnId(params) {
  return (
    (typeof params?.turnId === 'string' && params.turnId) ||
    (typeof params?.turn?.id === 'string' && params.turn.id) ||
    null
  );
}

function isAgentMessage(item) {
  return item?.type === 'agentMessage' || item?.type === 'agent_message';
}

async function runSingleProbeTurn(conn, threadId) {
  const bufferedEvents = [];
  const completedAgentItems = [];
  const eventMethods = new Set();
  let turnId = null;
  let settled = false;
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  function finish(payload) {
    if (settled) return;
    settled = true;
    resolveDone(payload);
  }

  function processEvent({ method, params }) {
    if (params?.threadId && params.threadId !== threadId) return;
    eventMethods.add(method);
    const evTurnId = eventTurnId(params);
    if (method === 'item/completed') {
      if (!evTurnId) return;
      if (!turnId) {
        bufferedEvents.push({ method, params });
        return;
      }
      if (evTurnId !== turnId) return;
      const item = params?.item || params;
      if (isAgentMessage(item)) completedAgentItems.push(item);
      return;
    }
    if (method === 'turn/completed') {
      if (!evTurnId) return;
      if (!turnId) {
        bufferedEvents.push({ method, params });
        return;
      }
      if (evTurnId !== turnId) return;
      finish({ kind: 'completed', params });
    }
  }

  const offEvent = conn.onEvent(processEvent);
  const offClose = conn.onClose((reason) => finish({ kind: 'closed', reason }));
  const timer = setTimeout(() => finish({ kind: 'timeout' }), TURN_TIMEOUT_MS);

  try {
    const startRes = await conn.request(
      'turn/start',
      { threadId, input: [{ type: 'text', text: PROBE_PROMPT }] },
      RPC_TIMEOUT_MS,
    );
    const startedTurnId = startRes?.turn?.id ?? startRes?.turnId ?? null;
    if (typeof startedTurnId !== 'string' || !startedTurnId) {
      return {
        ok: false,
        reason: 'missing_turn_id',
        topLevelKeys: sortedKeys(startRes),
      };
    }
    turnId = startedTurnId;
    for (const ev of bufferedEvents.splice(0)) processEvent(ev);

    const outcome = await donePromise;
    if (outcome.kind === 'timeout') {
      return {
        ok: false,
        turnId,
        timedOut: true,
        eventMethods: [...eventMethods].sort(),
      };
    }
    if (outcome.kind === 'closed') {
      return {
        ok: false,
        turnId,
        reason: 'connection_closed',
        closeReason: sanitizeText(outcome.reason, 120),
        eventMethods: [...eventMethods].sort(),
      };
    }

    const rawTurn =
      outcome.params?.turn && typeof outcome.params.turn === 'object' ? outcome.params.turn : {};
    const turnStatus = rawTurn.status || outcome.params?.status || 'unknown';
    const replyText = extractTurnText(rawTurn, [
      ...completedAgentItems,
      ...(Array.isArray(rawTurn.items) ? rawTurn.items : []),
      ...(Array.isArray(outcome.params?.items) ? outcome.params.items : []),
    ]);
    return {
      ok: turnStatus === 'completed',
      turnId,
      turnStatus,
      replyBytes: Buffer.byteLength(replyText, 'utf8'),
      matchedProbeOk: replyText.includes('PROBE_OK'),
      eventMethods: [...eventMethods].sort(),
    };
  } catch (err) {
    return { ok: false, error: summarizeError(err), eventMethods: [...eventMethods].sort() };
  } finally {
    clearTimeout(timer);
    offEvent();
    offClose();
  }
}

async function verifyPhase0McpIsolation(conn) {
  const servers = [];
  let cursor;
  let pages = 0;
  while (true) {
    if (pages >= MAX_MCP_PAGES) {
      return { ok: false, reason: 'mcp_status_pagination_limit', serverCount: servers.length, violations: [] };
    }
    let res;
    try {
      res = await conn.request('mcpServerStatus/list', cursor ? { cursor } : {}, RPC_TIMEOUT_MS);
    } catch (err) {
      return { ok: false, reason: 'mcp_status_failed', error: summarizeError(err), violations: [] };
    }
    pages += 1;
    const page = extractMcpServers(res);
    if (page === null) {
      return { ok: false, reason: 'malformed_mcp_status', topLevelKeys: sortedKeys(res), violations: [] };
    }
    servers.push(...page);
    const violations = checkDispatchIsolation(servers);
    if (violations.length > 0) {
      return { ok: false, reason: 'forbidden_dispatch_tools', serverCount: servers.length, violations };
    }
    cursor = res?.nextCursor || null;
    if (!cursor) break;
  }
  return { ok: true, serverCount: servers.length, pages, violations: [] };
}

async function safeRpc(conn, method, params) {
  try {
    const result = await conn.request(method, params, RPC_TIMEOUT_MS);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: summarizeError(err) };
  }
}

async function main() {
  const allowOnePersistent = process.argv.includes('--allow-one-persistent');
  const probeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-codex-probe-'));
  const activeConns = new Map(); // label -> conn
  const closeRecords = [];
  const serverRequests = [];
  const trackedThreads = new Map(); // threadId -> { phase, ephemeral, archived }

  const report = {
    schemaVersion: 1,
    overseerVersion: OVERSEER_VERSION,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    allowOnePersistent,
    probeCwdBase: path.basename(probeCwd),
    codexExeBase: null,
    aborted: false,
    abortReason: null,
    serverRequestsSeen: serverRequests,
    phase0: null,
    phase1: null,
    phase2: null,
    phase3: null,
    phase4: null,
  };

  let codexExe = null;
  let archiveMethodExists = false;

  async function openSession(label) {
    const conn = defaultConnect({
      exe: codexExe,
      cwd: probeCwd,
      rpcTimeoutMs: RPC_TIMEOUT_MS,
    });
    activeConns.set(label, conn);
    conn.onRequest((req) => handleServerRequest(req, serverRequests));
    const initRes = await conn.request(
      'initialize',
      {
        clientInfo: { name: 'agy-overseer-lifecycle-probe', version: OVERSEER_VERSION },
        capabilities: { experimentalApi: true },
      },
      RPC_TIMEOUT_MS,
    );
    conn.notify('initialized');
    return { conn, initRes };
  }

  async function closeSession(label) {
    const conn = activeConns.get(label);
    if (!conn) return { ok: true, exited: true };
    activeConns.delete(label);
    const res = await conn.close();
    const record = {
      label,
      ok: Boolean(res?.ok !== false && res?.exited !== false),
      reason: res?.reason ?? null,
    };
    closeRecords.push(record);
    return record;
  }

  function trackThread(threadId, meta) {
    if (!threadId) return;
    const prev = trackedThreads.get(threadId) || { archived: false };
    trackedThreads.set(threadId, { ...prev, ...meta });
  }

  try {
    codexExe = await resolveCodexExe();
    report.codexExeBase = path.basename(codexExe);

    // =========================================================================
    // Phase 0：0 线程创建 — 能力探测、MCP 隔离门禁、thread/list 脱敏键名与 archive 探测
    // =========================================================================
    const phase0 = {
      initializeKeys: [],
      mcpIsolation: null,
      threadList: null,
      threadArchiveProbe: null,
      conn0Close: null,
    };
    report.phase0 = phase0;

    const { conn: conn0, initRes: init0 } = await openSession('conn0');
    phase0.initializeKeys = sortedKeys(init0);

    phase0.mcpIsolation = await verifyPhase0McpIsolation(conn0);
    if (!phase0.mcpIsolation.ok) {
      report.aborted = true;
      report.abortReason = `phase0_mcp_isolation:${phase0.mcpIsolation.reason}`;
      phase0.conn0Close = await closeSession('conn0');
      process.exitCode = 2;
      return;
    }

    const list0 = await safeRpc(conn0, 'thread/list', { limit: 5 });
    phase0.threadList = list0.ok
      ? summarizeThreadList(list0.result)
      : { ok: false, error: list0.error };

    const archiveProbe = await safeRpc(conn0, 'thread/archive', {
      threadId: NONEXISTENT_PROBE_THREAD_ID,
    });
    if (archiveProbe.ok) {
      archiveMethodExists = true;
      phase0.threadArchiveProbe = { ok: true, methodExists: true, rpcCode: null };
    } else {
      const rpcCode = archiveProbe.error.rpcCode;
      archiveMethodExists = typeof rpcCode === 'number' && rpcCode !== -32601;
      phase0.threadArchiveProbe = {
        ok: false,
        methodExists: archiveMethodExists,
        rpcCode,
        message: archiveProbe.error.message,
      };
    }
    phase0.conn0Close = await closeSession('conn0');

    // =========================================================================
    // Phase 1：ephemeral: true 全周期 + 跨连接校验
    // =========================================================================
    const phase1 = {
      threadStart: null,
      turn: null,
      nameSet: null,
      sameConnRead: null,
      sameConnList: null,
      conn1Close: null,
      crossConnRead: null,
      crossConnResume: null,
      crossConnList: null,
      unexpectedArchive: null,
      conn2Close: null,
    };
    report.phase1 = phase1;

    const { conn: conn1 } = await openSession('conn1');
    const start1 = await safeRpc(conn1, 'thread/start', {
      cwd: probeCwd,
      ephemeral: true,
      threadSource: 'user',
      ...BASE_POLICY,
    });
    let ephThreadId = null;
    if (start1.ok) {
      ephThreadId = extractThreadId(start1.result);
      const t1 = extractThreadObj(start1.result);
      phase1.threadStart = {
        ok: Boolean(ephThreadId),
        hasThreadId: Boolean(ephThreadId),
        topLevelKeys: sortedKeys(start1.result),
        threadKeys: sortedKeys(t1),
        ephemeral: typeof t1?.ephemeral === 'boolean' ? t1.ephemeral : null,
        source: t1?.threadSource ?? t1?.source ?? null,
        cwdMatchesProbe: sameDirWin(t1?.cwd ?? start1.result?.cwd ?? null, probeCwd),
      };
      if (ephThreadId) {
        trackThread(ephThreadId, { phase: 'phase1', ephemeral: true, archived: false, persisted: false });
      }
    } else {
      phase1.threadStart = { ok: false, error: start1.error };
    }

    if (ephThreadId) {
      phase1.turn = await runSingleProbeTurn(conn1, ephThreadId);
      const name1 = await safeRpc(conn1, 'thread/name/set', {
        threadId: ephThreadId,
        name: '[Probe] Ephemeral',
      });
      phase1.nameSet = name1.ok ? { ok: true, keys: sortedKeys(name1.result) } : { ok: false, error: name1.error };

      const read1 = await safeRpc(conn1, 'thread/read', { threadId: ephThreadId, includeTurns: true });
      phase1.sameConnRead = read1.ok
        ? summarizeThreadRead(read1.result, ephThreadId, probeCwd)
        : { ok: false, error: read1.error };

      const list1 = await safeRpc(conn1, 'thread/list', { limit: 20 });
      phase1.sameConnList = list1.ok
        ? summarizeThreadList(list1.result, ephThreadId)
        : { ok: false, error: list1.error };
    }
    phase1.conn1Close = await closeSession('conn1');

    if (ephThreadId) {
      const { conn: conn2 } = await openSession('conn2');
      const read2 = await safeRpc(conn2, 'thread/read', { threadId: ephThreadId, includeTurns: true });
      phase1.crossConnRead = read2.ok
        ? summarizeThreadRead(read2.result, ephThreadId, probeCwd)
        : { ok: false, error: read2.error };

      const resume2 = await safeRpc(conn2, 'thread/resume', {
        threadId: ephThreadId,
        ...BASE_POLICY,
      });
      phase1.crossConnResume = resume2.ok
        ? {
            ok: true,
            idMatches: extractThreadId(resume2.result) === ephThreadId,
            topLevelKeys: sortedKeys(resume2.result),
          }
        : { ok: false, error: resume2.error };

      const list2 = await safeRpc(conn2, 'thread/list', { limit: 20 });
      phase1.crossConnList = list2.ok
        ? summarizeThreadList(list2.result, ephThreadId)
        : { ok: false, error: list2.error };

      if (phase1.crossConnList?.ok && phase1.crossConnList.found === true) {
        trackThread(ephThreadId, { persisted: true });
        if (archiveMethodExists) {
          const arch2 = await safeRpc(conn2, 'thread/archive', { threadId: ephThreadId });
          phase1.unexpectedArchive = arch2.ok
            ? { ok: true, keys: sortedKeys(arch2.result) }
            : { ok: false, error: arch2.error };
          if (arch2.ok) trackThread(ephThreadId, { archived: true });
        }
      }
      phase1.conn2Close = await closeSession('conn2');
    }

    // =========================================================================
    // Phase 2：threadSource 枚举（仅当 Phase 1 ephemeral: true 成功时执行，绝不发 turn/start）
    // =========================================================================
    if (phase1.threadStart?.ok) {
      const phase2 = { skipped: false, trials: {}, connPhase2Close: null };
      report.phase2 = phase2;
      const { conn: connP2 } = await openSession('connPhase2');
      for (const source of ['subagent', 'exec']) {
        const res = await safeRpc(connP2, 'thread/start', {
          cwd: probeCwd,
          ephemeral: true,
          threadSource: source,
          ...BASE_POLICY,
        });
        if (!res.ok) {
          phase2.trials[source] = { start: { ok: false, error: res.error }, listVisibility: null };
          continue;
        }
        const tid = extractThreadId(res.result);
        const tObj = extractThreadObj(res.result);
        const listRes = await safeRpc(connP2, 'thread/list', { limit: 20 });
        const listVis = listRes.ok
          ? summarizeThreadList(listRes.result, tid)
          : { ok: false, error: listRes.error };
        if (tid) {
          trackThread(tid, {
            phase: `phase2:${source}`,
            ephemeral: true,
            archived: false,
            persisted: Boolean(listVis?.ok && listVis.found === true),
          });
        }
        phase2.trials[source] = {
          start: {
            ok: Boolean(tid),
            hasThreadId: Boolean(tid),
            topLevelKeys: sortedKeys(res.result),
            threadKeys: sortedKeys(tObj),
            returnedSource: tObj?.threadSource ?? tObj?.source ?? null,
            ephemeral: typeof tObj?.ephemeral === 'boolean' ? tObj.ephemeral : null,
          },
          listVisibility: listVis,
        };
      }
      phase2.connPhase2Close = await closeSession('connPhase2');
    } else {
      report.phase2 = { skipped: true, reason: 'phase1_ephemeral_start_failed' };
    }

    // =========================================================================
    // Phase 3：单持久化线程验证续聊、改名、归档与归档后跨连接只读核查
    // =========================================================================
    if (!archiveMethodExists && !allowOnePersistent) {
      report.phase3 = {
        skipped: true,
        reason: 'thread_archive_unavailable_and_allow_one_persistent_not_set',
      };
    } else {
      const phase3 = {
        skipped: false,
        threadStart: null,
        nameSetV1: null,
        turn: null,
        conn3Close: null,
        resume: null,
        nameSetV2: null,
        readBeforeArchive: null,
        archive: null,
        listActiveAfterArchive: null,
        listArchivedAfterArchive: null,
        conn4Close: null,
        postArchiveCrossConnRead: null,
        conn5Close: null,
      };
      report.phase3 = phase3;

      const { conn: conn3 } = await openSession('conn3');
      const start3 = await safeRpc(conn3, 'thread/start', {
        cwd: probeCwd,
        ephemeral: false,
        threadSource: 'user',
        ...BASE_POLICY,
      });
      let persistThreadId = null;
      if (start3.ok) {
        persistThreadId = extractThreadId(start3.result);
        const t3 = extractThreadObj(start3.result);
        if (persistThreadId) {
          // 立即登记至 finally 清理队列，确保任何中途异常均可保底归档
          trackThread(persistThreadId, {
            phase: 'phase3',
            ephemeral: false,
            archived: false,
            persisted: true,
          });
        }
        phase3.threadStart = {
          ok: Boolean(persistThreadId),
          hasThreadId: Boolean(persistThreadId),
          topLevelKeys: sortedKeys(start3.result),
          threadKeys: sortedKeys(t3),
          ephemeral: typeof t3?.ephemeral === 'boolean' ? t3.ephemeral : null,
          source: t3?.threadSource ?? t3?.source ?? null,
          cwdMatchesProbe: sameDirWin(t3?.cwd ?? start3.result?.cwd ?? null, probeCwd),
        };
      } else {
        phase3.threadStart = { ok: false, error: start3.error };
      }

      if (persistThreadId) {
        const setV1 = await safeRpc(conn3, 'thread/name/set', {
          threadId: persistThreadId,
          name: '[Probe] V1',
        });
        phase3.nameSetV1 = setV1.ok ? { ok: true, keys: sortedKeys(setV1.result) } : { ok: false, error: setV1.error };
        phase3.turn = await runSingleProbeTurn(conn3, persistThreadId);
      }
      phase3.conn3Close = await closeSession('conn3');

      if (persistThreadId) {
        const { conn: conn4 } = await openSession('conn4');
        const res4 = await safeRpc(conn4, 'thread/resume', {
          threadId: persistThreadId,
          ...BASE_POLICY,
        });
        phase3.resume = res4.ok
          ? {
              ok: true,
              idMatches: extractThreadId(res4.result) === persistThreadId,
              topLevelKeys: sortedKeys(res4.result),
            }
          : { ok: false, error: res4.error };

        const setV2 = await safeRpc(conn4, 'thread/name/set', {
          threadId: persistThreadId,
          name: '[Probe] V2',
        });
        phase3.nameSetV2 = setV2.ok ? { ok: true, keys: sortedKeys(setV2.result) } : { ok: false, error: setV2.error };

        const read4 = await safeRpc(conn4, 'thread/read', {
          threadId: persistThreadId,
          includeTurns: true,
        });
        phase3.readBeforeArchive = read4.ok
          ? summarizeThreadRead(read4.result, persistThreadId, probeCwd)
          : { ok: false, error: read4.error };

        const arch4 = await safeRpc(conn4, 'thread/archive', { threadId: persistThreadId });
        phase3.archive = arch4.ok ? { ok: true, keys: sortedKeys(arch4.result) } : { ok: false, error: arch4.error };
        if (arch4.ok) {
          trackThread(persistThreadId, { archived: true });
        }

        const listActive = await safeRpc(conn4, 'thread/list', { limit: 20 });
        phase3.listActiveAfterArchive = listActive.ok
          ? summarizeThreadList(listActive.result, persistThreadId)
          : { ok: false, error: listActive.error };

        const listArchived = await safeRpc(conn4, 'thread/list', { archived: true, limit: 20 });
        phase3.listArchivedAfterArchive = listArchived.ok
          ? summarizeThreadList(listArchived.result, persistThreadId)
          : { ok: false, error: listArchived.error };

        phase3.conn4Close = await closeSession('conn4');

        // 新建 conn5：验证归档后仍可只读核查 thread/read(includeTurns: true)
        const { conn: conn5 } = await openSession('conn5');
        const read5 = await safeRpc(conn5, 'thread/read', {
          threadId: persistThreadId,
          includeTurns: true,
        });
        phase3.postArchiveCrossConnRead = read5.ok
          ? summarizeThreadRead(read5.result, persistThreadId, probeCwd)
          : { ok: false, error: read5.error };
        phase3.conn5Close = await closeSession('conn5');
      }
    }
  } finally {
    // =========================================================================
    // Phase 4：finally 保底清理 — 归档残余测试线程、核实全部连接关闭、删除临时目录并落盘脱敏报告
    // =========================================================================
    const phase4 = {
      fallbackArchiveAttempts: [],
      remainingConnsClosed: [],
      allConnectionsClosed: false,
      probeCwdRemoved: false,
      reportRelPath: 'dev-temp/codex-thread-lifecycle-probe-report.json',
    };

    // 1) 先关闭异常中途可能滞留的业务连接
    for (const label of [...activeConns.keys()]) {
      try {
        const closeRes = await closeSession(label);
        phase4.remainingConnsClosed.push(closeRes);
      } catch (err) {
        phase4.remainingConnsClosed.push({ label, ok: false, error: summarizeError(err) });
      }
    }

    // 2) 对所有未归档且需要保底归档的测试线程（持久化线程或意外落盘的 ephemeral 线程）执行归档
    const unarchived = [...trackedThreads.entries()].filter(
      ([, info]) => !info.archived && (info.persisted || !info.ephemeral),
    );
    if (unarchived.length > 0 && codexExe && archiveMethodExists && fs.existsSync(probeCwd)) {
      let cleanConnOpen = false;
      try {
        const { conn: cleanConn } = await openSession('connCleanup');
        cleanConnOpen = true;
        for (const [tid, info] of unarchived) {
          const res = await safeRpc(cleanConn, 'thread/archive', { threadId: tid });
          if (res.ok) trackThread(tid, { archived: true });
          phase4.fallbackArchiveAttempts.push({
            phase: info.phase,
            ok: res.ok,
            ...(res.ok ? {} : { error: res.error }),
          });
        }
      } catch (err) {
        phase4.fallbackArchiveAttempts.push({ phase: 'cleanup_connect', ok: false, error: summarizeError(err) });
      } finally {
        if (cleanConnOpen) {
          try {
            await closeSession('connCleanup');
          } catch {}
        }
      }
    }

    phase4.allConnectionsClosed =
      activeConns.size === 0 && closeRecords.every((r) => r.ok === true);
    phase4.closeSummary = closeRecords;

    // 3) 删除独立临时目录 probeCwd
    try {
      fs.rmSync(probeCwd, { recursive: true, force: true });
      phase4.probeCwdRemoved = !fs.existsSync(probeCwd);
    } catch (err) {
      phase4.probeCwdRemoved = false;
      phase4.probeCwdRemoveError = summarizeError(err);
    }

    report.finishedAt = new Date().toISOString();
    report.phase4 = phase4;

    // 4) 写入脱敏结构化报告
    try {
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
    } catch (err) {
      phase4.reportWriteError = summarizeError(err);
    }

    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
}

main().catch((err) => {
  process.stderr.write(`[codex-thread-lifecycle-probe] 执行失败：${sanitizeText(err?.message || err)}\n`);
  process.exitCode = 1;
});
